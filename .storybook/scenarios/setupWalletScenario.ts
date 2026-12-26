import { getOfflineRegistry, Keyring, type KeyringPair } from '@argonprotocol/mainchain';
import * as Vue from 'vue';
import { EthereumKeys } from '../../src-vue/lib/EthereumKeys.ts';
import {
  bigIntMax,
  BitcoinLock,
  createRuntimeExtrinsicError,
  MICROGONS_PER_ARGON,
  MICRONOTS_PER_ARGONOT,
  MoveToken,
  TxSigner,
  UnitOfMeasurement,
  type BlockWatch,
} from '@argonprotocol/apps-core';
import { BitcoinNetwork } from '@argonprotocol/bitcoin';
import { fn, mocked, spyOn } from 'storybook/test';
import type { IEthereumInboundTransferState } from '../../src-vue/interfaces/IEthereumInboundTransferTracker.ts';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../../src-vue/interfaces/IBitcoinLockRecord.ts';
import type { IBitcoinLockSummary } from '../../src-vue/interfaces/IBitcoinLockSummary.ts';
import {
  BitcoinUtxoSpendStatus,
  BitcoinUtxoStatus,
  type IBitcoinUtxoRecord,
} from '../../src-vue/interfaces/IBitcoinUtxoRecord.ts';
import { BitcoinReleaseStatus } from '../../src-vue/interfaces/IBitcoinReleaseRecord.ts';
import type { IWalletRecord } from '../../src-vue/lib/db/WalletsTable.ts';
import { ExtrinsicType } from '../../src-vue/interfaces/ITransactionRecord.ts';
import BitcoinLocks from '../../src-vue/lib/BitcoinLocks.ts';
import { BitcoinCooperativeReleases } from '../../src-vue/lib/BitcoinCooperativeReleases.ts';
import BitcoinMempool from '../../src-vue/lib/BitcoinMempool.ts';
import BitcoinUtxoTracking from '../../src-vue/lib/BitcoinUtxoTracking.ts';
import BitcoinReleases from '../../src-vue/lib/BitcoinReleases.ts';
import {
  completeInboundTransferProgress,
  completeOutboundTransferProgress,
  createCrosschainTransferProgress,
  formatCrosschainBlockStepDetail,
  getOutboundMintingAuthorizationWaitingDetail,
  INBOUND_TRANSFER_STEP_TITLES,
  OUTBOUND_TRANSFER_STEP_TITLES,
  setInboundArgonStepProgress,
  setInboundEthereumStepProgress,
  setInboundRelayStepProgress,
  setOutboundArgonStepProgress,
  setOutboundEthereumStepProgress,
  setOutboundMintingAuthorizationStepProgress,
  type ICrosschainTransferProgress,
} from '../../src-vue/lib/CrosschainTransferProgress.ts';
import {
  EthereumInboundTransferTracker,
  type IEthereumInboundActiveTransfer,
} from '../../src-vue/lib/EthereumInboundTransferTracker.ts';
import { loadEthereumChainConfig, type IEthereumChainConfig } from '../../src-vue/lib/EthereumClient.ts';
import {
  EthereumOutboundTransferTracker,
  type IEthereumOutboundActiveTransfer,
  type IEthereumOutboundTransferState,
} from '../../src-vue/lib/EthereumOutboundTransferTracker.ts';
import { defaultWalletData, type IWallet, type IWalletData, WalletType } from '../../src-vue/lib/Wallet.ts';
import {
  convertEthereumTokenBaseUnitsToRuntimeAmount,
  WalletForEthereum,
} from '../../src-vue/lib/WalletForEthereum.ts';
import { getCurrency } from '../../src-vue/stores/currency.ts';
import { getBitcoinLocks, getBitcoinTransactionOperations } from '../../src-vue/stores/bitcoin.ts';
import { useFinancials } from '../../src-vue/stores/financials.ts';
import { getEthereumMoveTracker } from '../../src-vue/stores/moveFromEthereum.ts';
import { getEthereumOutboundTransferTracker } from '../../src-vue/stores/moveToEthereum.ts';
import { getMyVault, getVaults } from '../../src-vue/stores/vaults.ts';
import { getWalletKeys, useWallets } from '../../src-vue/stores/wallets.ts';
import { TopTab } from '../../src-vue/interfaces/IConfig.ts';
import { getMainchainClient, getMiningFrames } from '../../src-vue/stores/mainchain.ts';
import { createBitcoinRelease, createScenarioTransactionInfo } from './setupBitcoinOverlayScenario.ts';
import { createScenarioVault } from './createScenarioVault.ts';
import { setupAppScenario } from './setupAppScenario.ts';

export type WalletScenario =
  | 'defaultArgon'
  | 'pendingBitcoinFunding'
  | 'pendingBitcoinRelease'
  | 'bitcoinUnattachedDeposit'
  | 'bitcoinWalletReleaseWaiting'
  | 'bitcoinWalletReleaseError'
  | 'bitcoinWalletReleaseFailed'
  | 'bitcoinSend'
  | 'bitcoinWalletDetails'
  | 'bitcoinWalletGuaranteePending'
  | 'bitcoinWalletGuaranteeUnavailable'
  | 'bitcoinWalletGuaranteePriceIncrease'
  | 'bitcoinWalletGuaranteeSubmitting'
  | 'bitcoinWalletGuaranteeError'
  | 'importReady'
  | 'importScanning'
  | 'importAccounts'
  | 'importUnavailable'
  | 'importFailure'
  | 'privateKeyError';

export type WalletTransferScenario =
  | 'inboundForm'
  | 'inboundEmpty'
  | 'inboundArgonOnly'
  | 'outboundForm'
  | 'outboundBitcoin'
  | 'feeLoading'
  | 'feeUnavailable'
  | 'ethPriceUnavailable'
  | 'insufficientEth'
  | 'existingInbound'
  | 'existingOutbound'
  | 'submittingInbound'
  | 'inboundEthereum'
  | 'inboundTransactionUnavailable'
  | 'inboundRelay'
  | 'inboundArgon'
  | 'submittingOutbound'
  | 'outboundArgon'
  | 'outboundAuthorization'
  | 'outboundEthereum'
  | 'outboundArgonFailed'
  | 'outboundArgonUnconfirmed'
  | 'outboundArgonFeeUnavailable'
  | 'attentionError'
  | 'outboundArgonError'
  | 'outboundMinimumBalanceError'
  | 'outboundGenericError'
  | 'outboundRestrictedFundsError'
  | 'outboundUnsupportedTransactionError'
  | 'completeInbound'
  | 'completeOutbound';

type WalletScenarioState = {
  cleanup?: () => void;
};

type EthereumBalanceScan = WalletForEthereum[];

const argon = BigInt(MICROGONS_PER_ARGON);
const argonot = BigInt(MICRONOTS_PER_ARGONOT);
const eth = 10n ** 18n;

type WalletTransferScenarioState = {
  cleanup?: () => void;
};

export function setupWalletScenario(state: WalletScenario): WalletScenarioState {
  const isWalletRelease =
    state === 'bitcoinWalletReleaseWaiting' ||
    state === 'bitcoinWalletReleaseError' ||
    state === 'bitcoinWalletReleaseFailed';
  const isPendingBitcoinRelease = state === 'pendingBitcoinRelease' || isWalletRelease;
  const isBitcoinWalletDetails =
    state === 'bitcoinWalletDetails' ||
    state === 'bitcoinWalletGuaranteePending' ||
    state === 'bitcoinWalletGuaranteeUnavailable' ||
    state === 'bitcoinWalletGuaranteePriceIncrease' ||
    state === 'bitcoinWalletGuaranteeSubmitting' ||
    state === 'bitcoinWalletGuaranteeError';
  const hasBitcoinChannelAccess = isBitcoinWalletDetails || isWalletRelease;
  const guaranteeRateMicrogonsPerBtc = state === 'bitcoinWalletGuaranteeUnavailable' ? 6_800_000_000n : 68_000_000_000n;
  const { wallets } = setupAppScenario({
    selectedTab: TopTab.Home,
    config: hasBitcoinChannelAccess ? { hasExtensionTreasury: true } : undefined,
  });
  Object.assign(getVaults().operatorNamesByVaultId, { 7: 'Testing', 101: 'Testing', 102: 'Testing', 103: 'Testing' });
  Object.assign(getMyVault(), {
    getBitcoinReleaseRequestTxInfo: fn(() => undefined),
    getTxInfoByType: fn(() => undefined),
  });
  const currency = getCurrency();
  const financials = useFinancials();
  const now = new Date('2026-08-16T12:00:00.000Z');
  mocked(BitcoinLocks).getFeeRates.mockRestore?.();
  const getFeeRates = spyOn(BitcoinLocks, 'getFeeRates').mockResolvedValue({
    fast: { feeRate: 3n, estimatedMinutes: 10 },
    medium: { feeRate: 1n, estimatedMinutes: 30 },
    slow: { feeRate: 1n, estimatedMinutes: 60 },
  });
  if (state === 'bitcoinWalletReleaseWaiting') {
    getMiningFrames().getFrameDate = fn(() => new Date(Date.now() + 11 * 24 * 60 * 60 * 1_000));
  }

  spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const ethereumTreasury: IWalletRecord = {
    id: 41,
    walletType: 'ethereum',
    name: 'Ethereum Treasury',
    address: '0x1111111111111111111111111111111111111111',
    sortOrder: 1,
    createdAt: now,
    updatedAt: now,
  };
  const ethereumSavings: IWalletRecord = {
    id: 42,
    walletType: 'ethereum',
    name: 'Ethereum Savings',
    address: '0x2222222222222222222222222222222222222222',
    sortOrder: 2,
    createdAt: now,
    updatedAt: now,
  };
  const importedWallet: IWalletRecord = {
    id: 43,
    walletType: 'ethereum',
    name: 'Imported Storybook',
    address: '0x3333333333333333333333333333333333333333',
    sortOrder: 3,
    createdAt: now,
    updatedAt: now,
  };
  const bitcoinChannels = Vue.reactive<IBitcoinLockRecord[]>([]);
  const bitcoinUtxos = Vue.reactive<IBitcoinUtxoRecord[]>([]);
  if (state === 'bitcoinSend') {
    bitcoinChannels.push(
      createBitcoinChannel('storybook-sendable-channel-one', 101, 1_000_000n),
      createBitcoinChannel('storybook-sendable-channel-two', 102, 2_000_000n),
      createBitcoinChannel('storybook-liquid-channel', 103, 5_000_000n, 4_000_000n),
    );
  } else if (isBitcoinWalletDetails) {
    Object.assign(getVaults().operatorNamesByVaultId, { 101: 'Testing', 103: 'Backup' });
    bitcoinChannels.push(
      createBitcoinChannel('storybook-wallet-channel-one', 101, 1_000_000n),
      createBitcoinChannel('storybook-wallet-channel-two', 102, 2_000_000n, 0n, 101, 1),
      createBitcoinChannel('storybook-wallet-partial-channel', 103, 5_000_000n, 4_000_000n),
      createBitcoinChannel('storybook-wallet-fully-allocated-channel', 104, 5_000_000n, 5_000_000n),
    );
    bitcoinChannels[0].securitizationCoverageMicrogons = 500n * argon;
    bitcoinChannels[1].securitizationCoverageMicrogons = 750n * argon;
    bitcoinChannels[2].securitizationCoverageMicrogons = 350n * argon;
    if (state === 'bitcoinWalletGuaranteePriceIncrease') {
      bitcoinChannels[0].microgonsAtTargetPerBtc = 34_000_000_000n;
      bitcoinChannels[0].securitizationCoverageMicrogons = 340n * argon;
    }
  } else if (state === 'pendingBitcoinFunding' || isPendingBitcoinRelease) {
    const isRelease = isPendingBitcoinRelease;
    const fundingUtxo: IBitcoinUtxoRecord = {
      id: 201,
      lockId: 101,
      txid: 'synthetic-pending-bitcoin-channel-funding',
      vout: 0,
      satoshis: 5_000_000n,
      network: 'bitcoin',
      status: isRelease ? BitcoinUtxoStatus.FundingUtxo : BitcoinUtxoStatus.SeenOnMempool,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      activeReleaseId: isRelease ? 'synthetic-pending-bitcoin-release' : undefined,
      firstSeenAt: new Date('2026-08-16T14:10:00.000Z'),
      firstSeenBitcoinHeight: 250_010,
      createdAt: new Date('2026-08-16T14:10:00.000Z'),
      updatedAt: new Date('2026-08-16T14:12:00.000Z'),
    };
    bitcoinChannels.push({
      uuid: 'synthetic-pending-bitcoin-channel',
      lockId: 101,
      status: isRelease ? BitcoinLockStatus.Releasing : BitcoinLockStatus.LockPendingFunding,
      securitizedSatoshis: 5_000_000n,
      securityFees: 0n,
      couponFeesPaid: 0n,
      fundHoldExtensionsByBitcoinExpirationHeight: {},
      fundedSatoshis: isRelease ? fundingUtxo.satoshis : 0n,
      fundingUtxoIds: isRelease ? [fundingUtxo.id] : [],
      activeReleaseId: isRelease ? fundingUtxo.activeReleaseId : undefined,
      cosignVersion: 'v1',
      network: 'bitcoin',
      hdPath: "m/84'/0'/0'/0/0'",
      vaultId: 7,
      createdAt: new Date('2026-08-16T14:00:00.000Z'),
      updatedAt: fundingUtxo.updatedAt,
    });
    bitcoinUtxos.push(fundingUtxo);
    if (isWalletRelease) {
      bitcoinChannels.push(createBitcoinChannel('storybook-available-bitcoin-channel', 103, 2_000_000n, 0n, 7));
    }
  } else if (state === 'bitcoinUnattachedDeposit') {
    const lock = createBitcoinChannel('storybook-unattached-bitcoin-channel', 101, 5_000_000n, 0n, 7);
    lock.fundingUtxoIds = [201];
    bitcoinChannels.push(lock);
    bitcoinUtxos.push(
      {
        id: 201,
        lockId: lock.lockId!,
        txid: 'synthetic-bitcoin-channel-funding',
        vout: 0,
        satoshis: lock.fundedSatoshis,
        network: 'bitcoin',
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        firstSeenAt: new Date('2026-08-16T14:10:00.000Z'),
        firstSeenBitcoinHeight: 250_010,
        createdAt: new Date('2026-08-16T14:10:00.000Z'),
        updatedAt: new Date('2026-08-16T14:12:00.000Z'),
      },
      {
        id: 202,
        lockId: lock.lockId!,
        txid: 'synthetic-unattached-bitcoin-deposit',
        vout: 1,
        satoshis: 1_250_000n,
        network: 'bitcoin',
        status: BitcoinUtxoStatus.Orphaned,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        firstSeenAt: new Date('2026-08-16T15:00:00.000Z'),
        firstSeenBitcoinHeight: 250_020,
        createdAt: new Date('2026-08-16T15:00:00.000Z'),
        updatedAt: new Date('2026-08-16T15:02:00.000Z'),
      },
    );
  }
  const releases: BitcoinReleases = Object.assign(Object.create(BitcoinReleases.prototype), {
    data: Vue.reactive({ releasesById: {} }),
  });
  Object.assign(releases, {
    acknowledgeFailedSend: fn(async (sendId: string) => {
      for (const release of Object.values(releases.data.releasesById)) {
        if (release.sendId === sendId && release.status === BitcoinReleaseStatus.Failed) {
          release.status = BitcoinReleaseStatus.FailedAcknowledged;
        }
      }
    }),
  });
  if (isPendingBitcoinRelease) {
    const isWaitingForCosigner = state === 'bitcoinWalletReleaseWaiting';
    const hasReleaseError = state === 'bitcoinWalletReleaseError';
    const hasFailedRelease = state === 'bitcoinWalletReleaseFailed';
    let status = BitcoinReleaseStatus.ConfirmingOnBitcoin;
    if (isWaitingForCosigner) status = BitcoinReleaseStatus.WaitingForVaultCosign;
    else if (hasFailedRelease) status = BitcoinReleaseStatus.Failed;
    else if (hasReleaseError) status = BitcoinReleaseStatus.ReadyForBitcoinBroadcast;
    let statusError: string | undefined;
    if (hasFailedRelease) statusError = 'Unable to submit this Bitcoin transaction.';
    else if (hasReleaseError) statusError = 'Unable to broadcast this Bitcoin transaction.';

    const release = createBitcoinRelease({
      id: 'synthetic-pending-bitcoin-release',
      sendId: isWaitingForCosigner ? 'synthetic-grouped-send' : 'synthetic-pending-bitcoin-release',
      lockId: 101,
      status,
      inputUtxoIds: [201],
      requestedReleaseAtTick: 10_001,
      cosignDueFrame: isWaitingForCosigner ? 10_002 : undefined,
      statusError,
      ...(isWaitingForCosigner
        ? {}
        : {
            bitcoinTxid: 'a'.repeat(64),
            bitcoinFirstSeenAt: new Date('2026-08-16T14:11:00.000Z'),
            bitcoinFirstSeenHeight: 250_011,
            bitcoinLastConfirmationCheckAt: new Date('2026-08-16T14:12:00.000Z'),
          }),
    });
    releases.data.releasesById[release.id] = release;
    if (hasFailedRelease) {
      const failedLock = bitcoinChannels.find(channel => channel.lockId === release.lockId)!;
      const failedUtxo = bitcoinUtxos.find(utxo => utxo.id === release.inputUtxoIds[0])!;
      failedLock.status = BitcoinLockStatus.LockFunded;
      failedLock.activeReleaseId = undefined;
      failedUtxo.activeReleaseId = undefined;
    }
    if (isWaitingForCosigner) {
      Object.assign(getVaults().operatorNamesByVaultId, { 7: 'Testing', 103: 'Backup' });
      const secondReleaseId = 'synthetic-second-bitcoin-release';
      const firstUtxo = bitcoinUtxos.find(utxo => utxo.id === release.inputUtxoIds[0])!;
      const secondUtxo: IBitcoinUtxoRecord = {
        ...firstUtxo,
        id: 202,
        lockId: 102,
        txid: 'synthetic-second-bitcoin-channel-funding',
        satoshis: 2_000_000n,
        activeReleaseId: secondReleaseId,
      };
      const secondLock = createBitcoinChannel('synthetic-second-bitcoin-channel', 102, secondUtxo.satoshis, 0n, 103, 1);
      Object.assign(secondLock, {
        status: BitcoinLockStatus.Releasing,
        fundingUtxoIds: [secondUtxo.id],
        activeReleaseId: secondReleaseId,
      });
      bitcoinChannels.push(secondLock);
      bitcoinUtxos.push(secondUtxo);
      const secondRelease = createBitcoinRelease({
        id: secondReleaseId,
        sendId: release.sendId,
        lockId: secondLock.lockId,
        releaseNumber: 1,
        status: BitcoinReleaseStatus.ConfirmingOnBitcoin,
        inputUtxoIds: [secondUtxo.id],
        bitcoinNetworkFee: 12_000n,
        destinationSatoshis: 1_988_000n,
        changeSatoshis: 0n,
        bitcoinTxid: 'b'.repeat(64),
      });
      releases.data.releasesById[secondRelease.id] = secondRelease;
    }
  }
  const bitcoinLocks: BitcoinLocks = Object.assign(Object.setPrototypeOf(getBitcoinLocks(), BitcoinLocks.prototype), {
    data: {
      bitcoinNetwork: BitcoinNetwork.Bitcoin,
      oracleBitcoinBlockHeight: 250_050,
      readiness: 'ready',
    },
    releases,
    utxoTracking: Object.assign(Object.create(BitcoinUtxoTracking.prototype) as BitcoinUtxoTracking, {
      data: Vue.reactive({
        utxosById: Object.fromEntries(bitcoinUtxos.map(utxo => [utxo.id, utxo])),
        utxosByKey: {},
        utxoIdsByLockId: {},
      }),
      load: fn((records: IBitcoinUtxoRecord[]) => bitcoinUtxos.splice(0, bitcoinUtxos.length, ...records)),
      refreshDepositSpend: fn(async () => undefined),
      getAllOrphanLifecycleUtxos: fn(() => bitcoinUtxos.filter(utxo => utxo.status === BitcoinUtxoStatus.Orphaned)),
      getUnresolvedOrphanRecords: fn(() =>
        bitcoinUtxos.filter(
          utxo =>
            utxo.status === BitcoinUtxoStatus.Orphaned &&
            utxo.isOnArgonChain !== false &&
            utxo.spendStatus !== BitcoinUtxoSpendStatus.Spent,
        ),
      ),
      getUtxoRecordById: fn((id: number) => bitcoinUtxos.find(utxo => utxo.id === id)),
      getUtxosForLock: fn((lockId: number) => bitcoinUtxos.filter(utxo => utxo.lockId === lockId)),
      getFundingUtxos: fn((lock: IBitcoinLockRecord) =>
        lock.fundingUtxoIds.flatMap(id => {
          const utxo = bitcoinUtxos.find(record => record.id === id);
          return utxo?.lockId === lock.lockId ? [utxo] : [];
        }),
      ),
      getObservedFundingUtxos: fn((lock: IBitcoinLockRecord) => {
        return bitcoinUtxos
          .filter(
            utxo =>
              utxo.lockId === lock.lockId &&
              utxo.status === BitcoinUtxoStatus.SeenOnMempool &&
              !utxo.fundingRejectionReason,
          )
          .sort((left, right) => left.firstSeenAt.getTime() - right.firstSeenAt.getTime());
      }),
      getFundingUtxoProcessingDetails: fn(() => ({
        progressPct: 42,
        confirmations: 1,
        expectedConfirmations: 4,
      })),
      acknowledgeBelowMinimum: fn(async (record: IBitcoinUtxoRecord) => {
        record.isDepositAcknowledged = true;
      }),
    }),
    load: fn(async () => undefined),
    getAllLocks: fn(() => bitcoinChannels),
    getActiveLocks: fn(() => bitcoinChannels.filter(lock => lock.status !== BitcoinLockStatus.Released)),
    getLockById: fn((lockId: number) => bitcoinChannels.find(lock => lock.lockId === lockId)),
    hasObservedFundingSignal: fn((lock: IBitcoinLockRecord) => bitcoinUtxos.some(utxo => utxo.lockId === lock.lockId)),
    getLockProcessingDetails: fn(() => ({
      progressPct: 42,
      confirmations: 1,
      expectedConfirmations: 4,
      receivedSatoshis: 5_000_000n,
    })),
    getLockProcessingError: fn(() => ''),
    formatP2wshAddress: fn((scriptHex: string) => BitcoinLocks.formatP2wshAddress(scriptHex, BitcoinNetwork.Bitcoin)),
    argonLiquidityForSatoshis: fn((satoshis: bigint, microgonsAtTargetPerBtc = guaranteeRateMicrogonsPerBtc) => {
      return (satoshis * microgonsAtTargetPerBtc) / 100_000_000n;
    }),
    isSecuritizationHoldExpired: fn(() => false),
    getSecuritizationHoldExpirationTime: fn(() => Date.UTC(2026, 11, 15, 16, 0, 0)),
    createLockSummary: fn((lock: IBitcoinLockRecord): IBitcoinLockSummary => {
      const satoshis = lock.fundedSatoshis || lock.securitizedSatoshis;
      const valueOfBtc = currency.convertSatToMicrogon(satoshis);
      const securityFees = lock.securityFees - lock.couponFeesPaid;
      const unlockAmount = lock.securitizationCoverageMicrogons ?? 0n;
      return {
        uuid: lock.uuid,
        lockId: lock.lockId,
        status: lock.status,
        statusDetails: {
          hasObservedFundingSignal: true,
          showReadyForBitcoin: false,
          isFundingSeenInMempoolOnly: false,
        },
        lockProcessingDetails: {
          progressPct: 100,
          confirmations: 6,
          expectedConfirmations: 6,
          receivedSatoshis: satoshis,
        },
        lockProcessingError: '',
        satoshis,
        valueOfBtc,
        totalLiquidity: 0n,
        pendingLiquidity: 0n,
        receivedLiquidity: 0n,
        valueBeyondLiquidity: valueOfBtc,
        startingCapital: valueOfBtc,
        endingCapital: valueOfBtc - unlockAmount - securityFees,
        ratchetPercent: 0,
        totalReturn: 0,
        securityFees,
        transactionFees: 0n,
        totalFees: securityFees,
        unlockAmount,
        createdAt: lock.createdAt,
        record: lock,
      };
    }),
    getReleaseProcessingDetails: fn(() => ({
      progressPct: 42,
      confirmations: 1,
      expectedConfirmations: 4,
    })),
    getRequestReleaseByVaultProgress: fn(() => (state === 'bitcoinWalletReleaseWaiting' ? 5.6 : 0)),
    isLockFunded: fn((lock: IBitcoinLockRecord) => lock.status === BitcoinLockStatus.LockFunded),
    getLockTermProgress: fn(() => 35),
    unlockDeadlineTime: fn(() => new Date('2026-10-16T12:00:00.000Z').getTime()),
    minimumSatoshiPerLock: fn(async () => 100_000n),
    calculateBitcoinNetworkFee: fn(async () => 12_000n),
  });
  Object.assign(releases, { bitcoinLocks, utxoTracking: bitcoinLocks.utxoTracking });
  if (state === 'bitcoinUnattachedDeposit') {
    mocked(getMainchainClient).mockResolvedValue({
      query: {
        bitcoinUtxos: {
          synchedBitcoinBlock: fn(async () => ({ blockHeight: 250_050, blockHash: `0x${'45'.repeat(32)}` })),
        },
      },
    } as never);
    const mempool = new BitcoinMempool();
    spyOn(mempool, 'getTxStatus').mockResolvedValue({
      isConfirmed: true,
      transactionBlockHeight: 250_020,
      transactionBlockTime: 1,
      argonBitcoinHeight: 250_050,
    });
    Object.assign(bitcoinLocks, {
      cooperativeReleases: new BitcoinCooperativeReleases(
        { getFinalizedApi: () => getMainchainClient(false) } as unknown as BlockWatch,
        mempool,
      ),
    });
  }
  if (isBitcoinWalletDetails) {
    const guaranteeVaults = Object.fromEntries(
      [101, 102, 103].map(vaultId => [vaultId, createScenarioVault({ vaultId })]),
    );
    Object.assign(getVaults(), {
      vaultsById: guaranteeVaults,
      refreshVault: fn(async (vaultId: number) => guaranteeVaults[vaultId]),
    });
    Object.assign(bitcoinLocks, {
      getTable: fn(async () => ({ updateFromCurrentLock: fn(async () => undefined) })),
      satoshisForArgonLiquidity: fn(
        async (microgons: bigint) => (microgons * 100_000_000n) / guaranteeRateMicrogonsPerBtc,
      ),
    });
    currency.fetchMainchainRates = fn(async () => ({
      [UnitOfMeasurement.ARGNOT]: 14_000_000n,
      [UnitOfMeasurement.USD]: 1_000_000n,
      [UnitOfMeasurement.BTC]: guaranteeRateMicrogonsPerBtc,
    }));
    mocked(getMainchainClient).mockResolvedValue({
      query: {
        bitcoinLocks: {
          microgonPerBtcHistory: fn(async () => [[10_000, guaranteeRateMicrogonsPerBtc]]),
        },
        crosschainTransfer: {
          transferTotalsByAccount: fn(async () => ({ microgonsIn: 0n })),
        },
      },
    } as never);
    spyOn(BitcoinLock, 'get').mockImplementation(async (_client, lockId) => {
      const record = bitcoinChannels.find(channel => channel.lockId === lockId);
      const scriptDetails = record?.scriptDetails;
      if (!record || !scriptDetails) return;

      return new BitcoinLock({
        lockId,
        p2wshScriptHashHex: scriptDetails.p2wshScriptHashHex,
        vaultId: record.vaultId,
        securitizedSatoshis: record.securitizedSatoshis,
        microgonsAtTargetPerBtc: record.microgonsAtTargetPerBtc ?? guaranteeRateMicrogonsPerBtc,
        securitizationCoverageMicrogons: record.securitizationCoverageMicrogons ?? 0n,
        securitizationTick: record.securitizationTick ?? 10_000,
        fundedSatoshis: record.fundedSatoshis,
        fundingUtxos: bitcoinUtxos
          .filter(utxo => record.fundingUtxoIds.includes(utxo.id))
          .map(utxo => ({ utxoRef: { txid: utxo.txid, vout: utxo.vout }, satoshis: utxo.satoshis })),
        fissionedSatoshis: record.fissionedSatoshis ?? 0n,
        ownerAccount: record.ownerAccount ?? wallets.defaultArgonWallet.address,
        securitizationRatio: record.securitizationRatio ?? 1,
        securityFees: record.securityFees,
        couponFeesPaid: record.couponFeesPaid,
        vaultPubkey: scriptDetails.vaultPubkey,
        vaultClaimPubkey: scriptDetails.vaultClaimPubkey,
        ownerPubkey: scriptDetails.ownerPubkey,
        vaultXpubSources: scriptDetails.vaultXpubSources,
        vaultClaimHeight: scriptDetails.vaultClaimHeight,
        openClaimHeight: scriptDetails.openClaimHeight,
        createdAtHeight: scriptDetails.createdAtHeight,
        securitizationHoldExpirationBitcoinHeight: record.securitizationHoldExpirationBitcoinHeight!,
        isFlexible: record.isFlexible ?? false,
        fundHoldExtensionsByBitcoinExpirationHeight: record.fundHoldExtensionsByBitcoinExpirationHeight,
        createdAtArgonBlock: record.createdAtArgonBlock ?? 1,
      });
    });
  }
  const ethereumWallets = new Map<number, WalletForEthereum>([
    [
      ethereumTreasury.id,
      createEthereumWallet(ethereumTreasury, {
        ...defaultWalletData,
        type: WalletType.ethereum,
        address: ethereumTreasury.address,
        availableMicrogons: 175n * argon,
        availableMicronots: 48n * argonot,
        totalMicrogons: 175n * argon,
        totalMicronots: 48n * argonot,
        balanceUpdatedAt: now,
      }),
    ],
    [
      ethereumSavings.id,
      createEthereumWallet(ethereumSavings, {
        ...defaultWalletData,
        type: WalletType.ethereum,
        address: ethereumSavings.address,
        availableMicrogons: 75n * argon,
        availableMicronots: 18n * argonot,
        totalMicrogons: 75n * argon,
        totalMicronots: 18n * argonot,
        balanceUpdatedAt: now,
      }),
    ],
  ]);

  Object.assign(currency, { isLoaded: true });
  const ethereumBalanceScan = getScanEthereumWalletBalances(state, ethereumTreasury, ethereumSavings, ethereumWallets);
  const bitcoinWalletTotalSatoshis = bitcoinChannels.reduce(
    (total, lock) =>
      lock.status === BitcoinLockStatus.LockFunded
        ? total + lock.fundedSatoshis - (lock.fissionedSatoshis ?? 0n)
        : total,
    0n,
  );
  Object.assign(financials, {
    savingsIsLoaded: true,
    savingsTotalValue:
      880n * argon +
      currency.convertMicronotTo(300n * argonot, UnitOfMeasurement.Microgon) +
      20n * argon +
      currency.convertSatToMicrogon(bitcoinWalletTotalSatoshis),
    bitcoinLiquidPendingMintMicrogons: 20n * argon,
    bitcoinWalletTotalSatoshis,
  });
  if (state === 'privateKeyError') {
    getWalletKeys().exportDefaultArgonPrivateKey = fn(async () => {
      throw new Error('Synthetic private-key export failure.');
    });
  }
  Object.assign(wallets, {
    isLoaded: true,
    load: fn(async () => undefined),
    defaultArgonWallet: Vue.reactive<IWallet>({
      ...defaultWalletData,
      type: WalletType.argon,
      address: '5StorybookInternalArgonWallet',
      availableMicrogons: 880n * argon,
      reservedMicrogons: 20n * argon,
      availableMicronots: 300n * argonot,
      totalMicrogons: 900n * argon,
      totalMicronots: 300n * argonot,
    }),
    miningBotWallet: Vue.reactive<IWallet>({
      ...defaultWalletData,
      type: WalletType.miningBot,
      address: '5StorybookMiningWallet',
      availableMicrogons: 425n * argon,
      availableMicronots: 125n * argonot,
      totalMicrogons: 425n * argon,
      totalMicronots: 125n * argonot,
    }),
    ethereumWallets: {
      persistedWallets: [...ethereumWallets.values()],
      length: ethereumWallets.size,
      find: fn((recordId: number) => ethereumWallets.get(recordId)),
      findByAddress: fn((address: string) =>
        [...ethereumWallets.values()].find(wallet => wallet.address.toLowerCase() === address.toLowerCase()),
      ),
      importPrivateKey:
        state === 'importFailure'
          ? fn(async () => {
              throw new Error('Synthetic import service failure.');
            })
          : fn(async () => createEthereumWallet(importedWallet)),
      importMnemonic: fn(async () => createEthereumWallet(importedWallet)),
      rename: fn(async (wallet: WalletForEthereum, name: string) => {
        wallet.setRecord({ ...wallet.record!, name: name.trim() });
      }),
      disconnect: fn(async (wallet: WalletForEthereum) => {
        ethereumWallets.delete(wallet.id!);
        const connectedWallets = wallets.ethereumWallets.persistedWallets as WalletForEthereum[];
        connectedWallets.splice(connectedWallets.indexOf(wallet), 1);
      }),
    },
  });
  wallets.argonWallets.defaultArgonWallet.data = wallets.defaultArgonWallet;
  Object.assign(wallets.bitcoinWallet, {
    getBitcoinLocks: () => bitcoinLocks,
    loadChannels: fn(async () => undefined),
    getChannelFundingAddress: fn((lock: IBitcoinLockRecord) => `bc1qstorybook${lock.lockId}`),
  });
  EthereumKeys.previewMnemonic = fn(() => [
    { address: ethereumTreasury.address, derivationPath: "m/44'/60'/0'/0/0" },
    { address: ethereumSavings.address, derivationPath: "m/44'/60'/0'/0/1" },
  ]);
  WalletForEthereum.inspect = ethereumBalanceScan.mock;
  mocked(loadEthereumChainConfig).mockResolvedValue(undefined);
  mocked(getBitcoinLocks).mockReturnValue(bitcoinLocks);
  const pendingGuaranteeTransaction =
    state === 'bitcoinWalletGuaranteePending'
      ? createScenarioTransactionInfo({
          extrinsicType: ExtrinsicType.BitcoinResecuritize,
          metadata: {
            bitcoin: {
              lockId: bitcoinChannels[0].lockId!,
              vaultId: bitcoinChannels[0].vaultId,
              securitizedSatoshis: bitcoinChannels[0].fundedSatoshis,
              microgonsAtTargetPerBtc: 68_000_000_000n,
              securityFee: 4_500_000n,
            },
          },
          progress: { progressPct: 45, confirmations: 1, expectedConfirmations: 4 },
        })
      : undefined;
  mocked(getBitcoinTransactionOperations).mockReturnValue({
    bitcoinLockResecuritize: {
      readCoverageTerms: fn(async (record: IBitcoinLockRecord) => {
        const client = await getMainchainClient(false);
        const lock = (await BitcoinLock.get(client, record.lockId!))!;
        return {
          client,
          priceIndex: currency.priceIndex,
          vault: getVaults().vaultsById[record.vaultId],
          lock,
          tick: 10_000,
          marketRate: guaranteeRateMicrogonsPerBtc,
          coverageRate: record.microgonsAtTargetPerBtc ?? guaranteeRateMicrogonsPerBtc,
          maximumCoverage: BitcoinLock.calculateLiquidityPromised({
            priceIndex: currency.priceIndex,
            satoshis: lock.fundedSatoshis,
            microgonsAtTargetPerBtc: guaranteeRateMicrogonsPerBtc,
          }),
          currentBitcoinHeight: 250_000,
        };
      }),
      getPendingResecuritizationTxInfo: fn((lockId: number) =>
        pendingGuaranteeTransaction?.tx.metadataJson.bitcoin.lockId === lockId
          ? pendingGuaranteeTransaction
          : undefined,
      ),
      submit:
        state === 'bitcoinWalletGuaranteeSubmitting'
          ? fn(() => new Promise(() => undefined))
          : state === 'bitcoinWalletGuaranteeError'
            ? fn(async () => {
                throw new Error('Unable to update Bitcoin cosigner guarantee.');
              })
            : fn(async () => undefined),
    },
    bitcoinLockRelease: {
      prepare: fn(async () => ({
        canAfford: true,
        availableBalance: 880n * argon,
        txFeePlusTip: 125_000n,
      })),
      submit: fn(async () => undefined),
      getPendingReleaseTxInfo: fn(() => undefined),
    },
    bitcoinOrphanRelease: {
      prepare: fn(async () => ({
        canAfford: true,
        availableBalance: 880n * argon,
        metadata: { bitcoinNetworkFee: 12_000n },
        txFeePlusTip: 125_000n,
      })),
      submit: fn(async () => undefined),
      getPendingReleaseTxInfo: fn(() => undefined),
    },
  } as never);
  getWalletKeys().getLiquidLockingSigner = fn(
    async () => new TxSigner(new Keyring({ type: 'sr25519' }).createFromUri('//Alice')),
  );
  mocked(getEthereumMoveTracker).mockReturnValue(createInboundTransferTracker());
  mocked(getEthereumOutboundTransferTracker).mockReturnValue(
    createOutboundTransferTracker(undefined, 'outboundForm').tracker,
  );

  const scenario: WalletScenarioState = {
    cleanup: () => {
      ethereumBalanceScan.cleanup?.();
      getFeeRates.mockRestore();
    },
  };
  return scenario;
}

function createBitcoinChannel(
  uuid: string,
  lockId: number,
  fundedSatoshis: bigint,
  fissionedSatoshis = 0n,
  vaultId = lockId,
  hdIndex = 0,
): IBitcoinLockRecord {
  const now = new Date('2026-08-16T14:00:00.000Z');
  return {
    uuid,
    lockId,
    status: BitcoinLockStatus.LockFunded,
    securitizedSatoshis: fundedSatoshis,
    fissionedSatoshis,
    securityFees: 0n,
    couponFeesPaid: 0n,
    scriptDetails: {
      p2wshScriptHashHex: `0020${lockId.toString(16).padStart(64, '0')}`,
      vaultPubkey: `02${'22'.repeat(32)}`,
      vaultClaimPubkey: `02${'33'.repeat(32)}`,
      ownerPubkey: `02${'44'.repeat(32)}`,
      vaultXpubSources: { parentFingerprint: new Uint8Array(4), cosignHdIndex: 0, claimHdIndex: 0 },
      vaultClaimHeight: 250_100,
      openClaimHeight: 250_200,
      createdAtHeight: 250_000,
    },
    securitizationHoldExpirationBitcoinHeight: 250_006,
    fundHoldExtensionsByBitcoinExpirationHeight: {},
    fundedSatoshis,
    fundingUtxoIds: [],
    cosignVersion: 'v1',
    network: 'bitcoin',
    hdPath: `m/84'/0'/0'/0/${hdIndex}'`,
    vaultId,
    createdAt: now,
    updatedAt: now,
  };
}

export function setupWalletTransferScenario(state: WalletTransferScenario): WalletTransferScenarioState {
  setupWalletScenario(state === 'outboundBitcoin' ? 'bitcoinSend' : 'defaultArgon');
  const currency = getCurrency();
  currency.microgonsPer.ETH = state === 'ethPriceUnavailable' ? argon : 2_500_000_000n;
  currency.hasEthPrice = state !== 'ethPriceUnavailable';

  const inboundTransfer = createInboundTransfer(state);
  const outboundTransfer = createOutboundTransfer(state);
  const inboundTracker = createInboundTransferTracker(
    state === 'existingInbound' || state === 'inboundTransactionUnavailable' ? inboundTransfer : undefined,
    inboundTransfer,
  );
  const outbound = createOutboundTransferTracker(
    state === 'existingOutbound' || state === 'outboundArgonFailed' || state === 'outboundArgonUnconfirmed'
      ? outboundTransfer
      : undefined,
    state,
    outboundTransfer,
  );
  const wallets = useWallets();
  const ethereumWallet = wallets.ethereumWallets.find(41);
  if (!ethereumWallet) throw new Error('Ethereum Treasury story wallet is missing.');
  wallets.argonWallets.defaultArgonWallet.data.otherTokens = [];
  if (state === 'outboundArgonFeeUnavailable') {
    wallets.argonWallets.defaultArgonWallet.data.availableMicrogons = 0n;
  }
  Object.assign(ethereumWallet.data, {
    ...defaultWalletData,
    type: WalletType.ethereum,
    address: '0x1111111111111111111111111111111111111111',
    availableMicrogons: state === 'inboundEmpty' ? 0n : 175n * argon,
    availableMicronots: state === 'inboundEmpty' || state === 'inboundArgonOnly' ? 0n : 48n * argonot,
    totalMicrogons: state === 'inboundEmpty' ? 0n : 175n * argon,
    totalMicronots: state === 'inboundEmpty' || state === 'inboundArgonOnly' ? 0n : 48n * argonot,
    otherTokens: [
      {
        symbol: 'ETH',
        decimals: 18,
        address: null,
        chain: 'ethereum',
        unitOfMeasurement: UnitOfMeasurement.ETH,
        value: state === 'insufficientEth' ? eth / 2_000n : 3n * eth,
      },
    ],
    balanceUpdatedAt: new Date('2026-08-16T12:00:00.000Z'),
  });

  mocked(loadEthereumChainConfig).mockResolvedValue({
    chainId: 1,
    gatewayAddress: '0x5555555555555555555555555555555555555555',
    argonTokenAddress: '0x6666666666666666666666666666666666666666',
    argonotTokenAddress: '0x7777777777777777777777777777777777777777',
  } satisfies IEthereumChainConfig);
  mocked(getEthereumMoveTracker).mockReturnValue(inboundTracker);
  mocked(getEthereumOutboundTransferTracker).mockReturnValue(outbound.tracker);

  const scenario: WalletTransferScenarioState = {};

  if (outbound.cleanup) scenario.cleanup = outbound.cleanup;
  return scenario;
}

function getScanEthereumWalletBalances(
  state: WalletScenario,
  ethereumTreasury: IWalletRecord,
  ethereumSavings: IWalletRecord,
  ethereumWallets: Map<number, WalletForEthereum>,
) {
  if (state === 'importScanning') {
    let resolveScan: ((balances: EthereumBalanceScan) => void) | undefined;
    return {
      mock: fn(
        () =>
          new Promise<EthereumBalanceScan>(resolve => {
            resolveScan = resolve;
          }),
      ),
      cleanup: () => resolveScan?.([]),
    };
  }

  return {
    mock: fn(async () => {
      const unavailable = state === 'importUnavailable';
      return [
        unavailable
          ? createEthereumWallet(ethereumTreasury, {
              ...defaultWalletData,
              type: WalletType.ethereum,
              address: ethereumTreasury.address,
              fetchErrorMsg: 'Synthetic network error.',
            })
          : ethereumWallets.get(ethereumTreasury.id)!,
        ethereumWallets.get(ethereumSavings.id)!,
      ];
    }),
  };
}

function createEthereumWallet(record: IWalletRecord, data?: IWalletData<WalletType.ethereum>): WalletForEthereum {
  const wallet = new WalletForEthereum(record.address, undefined, record);
  if (data) wallet.data = Vue.reactive(data);
  wallet.refresh = fn(async () => undefined);
  return Vue.markRaw(wallet);
}

function createInboundTransfer(state: WalletTransferScenario): IEthereumInboundActiveTransfer | undefined {
  let progress = createCrosschainTransferProgress(INBOUND_TRANSFER_STEP_TITLES);
  let isSubmitting = false;
  let hasPersistedTransfer = true;
  let needsAttention = false;
  let isComplete = false;
  let error = '';

  switch (state) {
    case 'submittingInbound':
      isSubmitting = true;
      hasPersistedTransfer = false;
      progress = setInboundEthereumStepProgress(progress, {
        progressPct: 0,
        detail: 'Preparing Ethereum transfer...',
      });
      break;
    case 'inboundEthereum':
    case 'existingInbound':
      progress = setInboundEthereumStepProgress(progress, {
        progressPct: 42,
        detail: formatCrosschainBlockStepDetail({
          blockType: 'Ethereum',
          confirmations: 5,
          expectedConfirmations: 12,
        }),
        confirmations: 5,
        expectedConfirmations: 12,
      });
      break;
    case 'inboundTransactionUnavailable':
      needsAttention = true;
      error = "This transfer has stalled and can't complete. Check your Ethereum wallet before trying again.";
      progress = setInboundEthereumStepProgress(progress, {
        progressPct: 0,
        detail: 'Submitted to Ethereum. Waiting for confirmation...',
      });
      break;
    case 'inboundRelay':
      progress = setInboundRelayStepProgress(progress, {
        progressPct: 58,
        detail: 'Waiting for Argon proof of 18 Ethereum blocks',
      });
      break;
    case 'inboundArgon':
      progress = setInboundArgonStepProgress(progress, {
        progressPct: 50,
        detail: formatCrosschainBlockStepDetail({
          blockType: 'Argon',
          confirmations: 1,
          expectedConfirmations: 4,
        }),
        hint: 'Argon is finalizing this transfer now.',
      });
      break;
    case 'completeInbound':
      hasPersistedTransfer = false;
      isComplete = true;
      progress = completeInboundTransferProgress(progress, 'Confirmed on Argon.');
      break;
    default:
      return;
  }

  return {
    id: 'storybook-inbound-transfer',
    moveToken: MoveToken.ARGN,
    startedAt: Date.parse('2026-08-16T12:00:00.000Z'),
    sourceAddress: '0x1111111111111111111111111111111111111111',
    transferState: {
      isSubmitting,
      hasPersistedTransfer,
      needsAttention,
      isComplete,
      amount: 175n * argon,
      targetWalletType: WalletType.argon,
      progress: stabilizeProgress(progress),
      error,
    } satisfies IEthereumInboundTransferState,
  };
}

function createOutboundTransfer(state: WalletTransferScenario): IEthereumOutboundActiveTransfer | undefined {
  let progress = createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES);
  let isSubmitting = false;
  let hasPersistedTransfer = true;
  let needsAttention = false;
  let isComplete = false;
  let error = '';

  switch (state) {
    case 'submittingOutbound':
      isSubmitting = true;
      hasPersistedTransfer = false;
      progress = setOutboundArgonStepProgress(progress, {
        progressPct: 0,
        detail: 'Submitting to Argon miners...',
      });
      break;
    case 'outboundArgon':
    case 'existingOutbound':
      progress = setOutboundArgonStepProgress(progress, {
        progressPct: 67,
        detail: formatCrosschainBlockStepDetail({
          blockType: 'Argon',
          confirmations: 2,
          expectedConfirmations: 4,
        }),
        confirmations: 2,
        expectedConfirmations: 4,
      });
      break;
    case 'outboundAuthorization':
      progress = setOutboundMintingAuthorizationStepProgress(progress, {
        progressPct: 45,
        detail: getOutboundMintingAuthorizationWaitingDetail({ approvalPercent: 45 }),
        approvalPercent: 45,
        remainingMintingAuthorizationMicrogons: 115n * argon,
      });
      break;
    case 'outboundEthereum':
      progress = setOutboundEthereumStepProgress(progress, {
        progressPct: 75,
        detail: formatCrosschainBlockStepDetail({
          blockType: 'Ethereum',
          confirmations: 8,
          expectedConfirmations: 12,
        }),
        confirmations: 8,
        expectedConfirmations: 12,
      });
      break;
    case 'outboundArgonError':
    case 'outboundMinimumBalanceError':
    case 'outboundGenericError':
    case 'outboundRestrictedFundsError':
    case 'outboundUnsupportedTransactionError': {
      needsAttention = true;
      const errorCode = {
        outboundArgonError: 'Token.FundsUnavailable',
        outboundMinimumBalanceError: 'bitcoinLocks.AccountWouldGoBelowMinimumBalance',
        outboundGenericError: 'Arithmetic.Overflow',
        outboundRestrictedFundsError: 'Token.Frozen',
        outboundUnsupportedTransactionError: 'Token.Unsupported',
      }[state];
      error = createRuntimeExtrinsicError({ registry: getOfflineRegistry() }, { errorCode }).message;
      progress = setOutboundArgonStepProgress(progress, {
        progressPct: 67,
        detail: 'Argon transaction failed.',
      });
      break;
    }
    case 'attentionError':
      needsAttention = true;
      error = 'Ethereum submission needs attention. The transfer remains recorded for recovery.';
      progress = setOutboundMintingAuthorizationStepProgress(progress, {
        progressPct: 62,
        detail: getOutboundMintingAuthorizationWaitingDetail({ approvalPercent: 62 }),
        approvalPercent: 62,
      });
      break;
    case 'outboundArgonFailed':
    case 'outboundArgonUnconfirmed':
      hasPersistedTransfer = false;
      needsAttention = true;
      error =
        state === 'outboundArgonUnconfirmed'
          ? 'Unable to confirm the Argon transaction outcome yet.'
          : 'Transaction failed due to insufficient funds.';
      progress = setOutboundArgonStepProgress(progress, {
        progressPct: 0,
        detail: state === 'outboundArgonUnconfirmed' ? 'Checking the Argon request outcome.' : 'Argon transfer failed.',
      });
      break;
    case 'completeOutbound':
      hasPersistedTransfer = false;
      isComplete = true;
      progress = completeOutboundTransferProgress(progress, 'Confirmed on Ethereum.');
      break;
    default:
      return;
  }

  return {
    id: 'storybook-outbound-transfer',
    moveToken: MoveToken.ARGN,
    argonSourceAddress: '5StorybookInternalArgonWallet',
    destinationAddress: '0x1111111111111111111111111111111111111111',
    transferState: {
      isSubmitting,
      hasPersistedTransfer,
      needsAttention,
      isFailureAcknowledged: false,
      isComplete,
      amount: 875n * argon,
      sourceWalletType: WalletType.argon,
      progress: stabilizeProgress(progress),
      error,
    } satisfies IEthereumOutboundTransferState,
  };
}

function createInboundTransferTracker(
  initialTransfer?: IEthereumInboundActiveTransfer,
  submittedTransfer?: IEthereumInboundActiveTransfer,
): EthereumInboundTransferTracker {
  const tracker = Object.create(EthereumInboundTransferTracker.prototype) as EthereumInboundTransferTracker;
  tracker.data = Vue.reactive({
    readiness: 'ready',
    loadError: '',
    transfersById: initialTransfer ? { [initialTransfer.id]: initialTransfer } : {},
    recordsById: initialTransfer?.persistedRecord ? { [initialTransfer.id]: initialTransfer.persistedRecord } : {},
    latestTransferIdByToken: initialTransfer ? { [initialTransfer.moveToken]: initialTransfer.id } : {},
  });
  tracker.load = fn(async () => undefined);
  tracker.estimateFeeWei = fn(async () => eth / 1_000n);
  tracker.startMove = fn(async args => {
    if (submittedTransfer) {
      tracker.data.transfersById[submittedTransfer.id] = submittedTransfer;
      if (submittedTransfer.persistedRecord)
        tracker.data.recordsById[submittedTransfer.id] = submittedTransfer.persistedRecord;
      tracker.data.latestTransferIdByToken[submittedTransfer.moveToken] = submittedTransfer.id;
      return submittedTransfer;
    }

    const transfer: IEthereumInboundActiveTransfer = {
      id: 'storybook-inbound-submission',
      moveToken: args.moveToken,
      transferState: {
        isSubmitting: true,
        hasPersistedTransfer: false,
        needsAttention: false,
        isComplete: false,
        amount: convertEthereumTokenBaseUnitsToRuntimeAmount(args.amountBaseUnits),
        targetWalletType: args.targetWalletType,
        progress: stabilizeProgress(
          setInboundEthereumStepProgress(createCrosschainTransferProgress(INBOUND_TRANSFER_STEP_TITLES), {
            progressPct: 0,
            detail: 'Preparing Ethereum transfer...',
          }),
        ),
        error: '',
      },
    };

    tracker.data.transfersById[transfer.id] = transfer;
    tracker.data.latestTransferIdByToken[transfer.moveToken] = transfer.id;
    return transfer;
  });
  tracker.dismissFailedTransfer = fn(async id => {
    discardScenarioTransfer(tracker.data, id);
  });
  tracker.clearCompletedTransfer = fn(id => {
    discardScenarioTransfer(tracker.data, id);
  });
  return tracker;
}

function createOutboundTransferTracker(
  initialTransfer: IEthereumOutboundActiveTransfer | undefined,
  state: WalletTransferScenario,
  submittedTransfer?: IEthereumOutboundActiveTransfer,
): { tracker: EthereumOutboundTransferTracker; cleanup?: () => void } {
  const tracker = Object.create(EthereumOutboundTransferTracker.prototype) as EthereumOutboundTransferTracker;
  tracker.data = Vue.reactive({
    readiness: 'ready',
    loadError: '',
    recordsById: initialTransfer?.persistedRecord ? { [initialTransfer.id]: initialTransfer.persistedRecord } : {},
    transfersById: initialTransfer ? { [initialTransfer.id]: initialTransfer } : {},
    latestTransferIdByToken: initialTransfer ? { [initialTransfer.moveToken]: initialTransfer.id } : {},
  });
  tracker.load = fn(async () => undefined);
  tracker.getTransfer = fn((id: string) => tracker.data.transfersById[id]);
  tracker.quoteTransferOut = fn(async ({ amount, availableAmount, eligibleCommitmentAmount, moveToken }) => {
    const transactionFeeMicrogons = 25_000n;
    const mintingAuthorityTip = 50_000n;
    let costs = mintingAuthorityTip;
    if (moveToken === MoveToken.ARGN) {
      costs += transactionFeeMicrogons;
    }

    let maximumAmount = bigIntMax(availableAmount - costs - 10_000n, 0n);
    if (eligibleCommitmentAmount !== undefined) {
      const commitmentMaximum = bigIntMax(eligibleCommitmentAmount - mintingAuthorityTip, 0n);
      if (commitmentMaximum < maximumAmount) maximumAmount = commitmentMaximum;
    }
    let amountToTransfer = amount;
    if (amountToTransfer > maximumAmount) {
      amountToTransfer = maximumAmount;
    }

    const amountToSpend = amountToTransfer + costs;
    return {
      amountToTransfer,
      amountToSpend,
      transactionFeeMicrogons,
      mintingAuthorityTip,
    };
  });
  tracker.getTransferOutUnavailableReason = fn(async () => undefined);

  let cleanup: (() => void) | undefined;
  if (state === 'feeLoading') {
    const pendingEstimates = new Set<(estimate: readonly [bigint, bigint] | undefined) => void>();
    tracker.estimateFeeRangeWei = fn(
      () =>
        new Promise<readonly [bigint, bigint] | undefined>(resolve => {
          pendingEstimates.add(resolve);
        }),
    );
    cleanup = () => {
      for (const resolveEstimate of pendingEstimates) {
        resolveEstimate(undefined);
      }
      pendingEstimates.clear();
    };
  } else if (state === 'feeUnavailable') {
    tracker.estimateFeeRangeWei = fn(async () => {
      throw new Error('Unable to estimate network fees.');
    });
  } else {
    tracker.estimateFeeRangeWei = fn(async () => [2n * (eth / 1_000n), 4n * (eth / 1_000n)] as const);
  }

  tracker.startMove = fn(async args => {
    if (submittedTransfer) {
      tracker.data.transfersById[submittedTransfer.id] = submittedTransfer;
      tracker.data.latestTransferIdByToken[submittedTransfer.moveToken] = submittedTransfer.id;
      return submittedTransfer;
    }

    const transfer: IEthereumOutboundActiveTransfer = {
      id: 'storybook-outbound-submission',
      moveToken: args.moveToken,
      transferState: {
        isSubmitting: true,
        hasPersistedTransfer: false,
        needsAttention: false,
        isFailureAcknowledged: false,
        isComplete: false,
        amount: args.amount,
        sourceWalletType: args.sourceWalletType,
        progress: stabilizeProgress(
          setOutboundArgonStepProgress(createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES), {
            progressPct: 0,
            detail: 'Submitting to Argon miners...',
          }),
        ),
        error: '',
      },
    };

    tracker.data.transfersById[transfer.id] = transfer;
    tracker.data.latestTransferIdByToken[transfer.moveToken] = transfer.id;
    return transfer;
  });
  tracker.dismissFailedTransfer = fn(async id => {
    discardScenarioTransfer(tracker.data, id);
  });
  if (state === 'outboundArgonUnconfirmed') {
    tracker.getPendingAmount = fn(() => 875n * argon);
  }
  tracker.clearCompletedTransfer = fn(id => {
    discardScenarioTransfer(tracker.data, id);
  });
  return cleanup ? { tracker, cleanup } : { tracker };
}

function stabilizeProgress(progress: ICrosschainTransferProgress): ICrosschainTransferProgress {
  for (const step of progress.steps) {
    step.startedAt = undefined;
    step.estimatedDurationMs = undefined;
  }

  return progress;
}

function discardScenarioTransfer(
  data: EthereumInboundTransferTracker['data'] | EthereumOutboundTransferTracker['data'],
  id: string,
) {
  const transfer = data.transfersById[id];
  if (!transfer) return;

  delete data.transfersById[id];
  if (data.latestTransferIdByToken[transfer.moveToken] === id) {
    delete data.latestTransferIdByToken[transfer.moveToken];
  }
}
