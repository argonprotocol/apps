import type { GenericEvent } from '@argonprotocol/mainchain';
import type { CurrentRuntimeQueries, RuntimeQueryResult } from '@argonprotocol/runtime-client';
import { AccountActivityKind, groupEventsByExtrinsic, isUserTransferEventSet } from '@argonprotocol/apps-core';
import {
  AccountActivityCoverageError,
  getHistoricalEventFieldAlternatives,
  toHistoricalEvent,
  type HistoricalEvent,
} from '@argonprotocol/runtime-client/events';

export { AccountActivityKind };

type PoolPosition = NonNullable<
  RuntimeQueryResult<CurrentRuntimeQueries['stabilizerPools']['positionIdsByAccount']>
>[number];

export const accountActivityKindNames = new Map<AccountActivityKind, string>([
  [AccountActivityKind.Transfer, 'transfer'],
  [AccountActivityKind.MiningBid, 'mining_bid'],
  [AccountActivityKind.MiningSeat, 'mining_seat'],
  [AccountActivityKind.VaultPosition, 'vault_position'],
  [AccountActivityKind.VaultRevenue, 'vault_revenue'],
  [AccountActivityKind.BondPosition, 'bond_position'],
  [AccountActivityKind.BitcoinLock, 'bitcoin_lock'],
  [AccountActivityKind.BitcoinMint, 'bitcoin_mint'],
  [AccountActivityKind.Crosschain, 'crosschain'],
  [AccountActivityKind.OperationalReward, 'operational_reward'],
  [AccountActivityKind.Fee, 'fee'],
  [AccountActivityKind.AccountBalance, 'account_balance'],
  [AccountActivityKind.GatewayOperations, 'gateway_operations'],
  [AccountActivityKind.StabilizerBuy, 'stabilizer_buy'],
  [AccountActivityKind.StabilizerPool, 'stabilizer_pool'],
]);

type IDecodedAccountActivityEvent = {
  mask: number;
  accounts: string[];
  vaultIds: number[];
  bondLotIds: number[];
  bitcoinLockIds: number[];
  mintingAuthoritySigningKeys: string[];
  poolPosition?: PoolPosition;
  poolReplacement?: PoolPosition;
};
type IAccountActivityEvent = Pick<GenericEvent, 'data' | 'method' | 'section'>;
type IAccountActivityEventGroup = Omit<ReturnType<typeof groupEventsByExtrinsic>[number], 'extrinsicEvents'> & {
  extrinsicEvents: readonly IAccountActivityEvent[];
  sourceAccount?: string;
};

type IAccountActivityResult = {
  accounts: { address: string; mask: number }[];
  vaults: { vaultId: number; mask: number }[];
  vaultOwners: { vaultId: number; address: string }[];
  bondLots: { bondLotId: number; mask: number }[];
  stabilizerPoolPositions: PoolPosition[];
  bitcoinLocks: { utxoId: number; mask: number }[];
  bitcoinLockOwners: { utxoId: number; address: string }[];
  bitcoinLockSuccessors?: { lockId: number; successorLockId: number }[];
  mintingAuthorities: { destinationSigningKey: string; mask: number }[];
  mintingAuthorityOwners: { destinationSigningKey: string; address: string }[];
};

export class AccountActivityDecoder {
  public decode(args: {
    eventGroups: readonly IAccountActivityEventGroup[];
    specVersion: number;
  }): IAccountActivityResult {
    const accountMasks = new Map<string, number>();
    const vaultMasks = new Map<number, number>();
    const vaultOwners: { vaultId: number; address: string }[] = [];
    const bondLotMasks = new Map<number, number>();
    const poolBeneficiaries = new Map<string, { parentCheckpointPosition: PoolPosition; address?: string }>();
    const unresolvedPoolPositions = new Map<string, PoolPosition>();
    const bitcoinLockMasks = new Map<number, number>();
    const bitcoinLockOwners: { utxoId: number; address: string }[] = [];
    const bitcoinLockSuccessors: NonNullable<IAccountActivityResult['bitcoinLockSuccessors']> = [];
    const mintingAuthorityMasks = new Map<string, number>();
    const mintingAuthorityOwners: { destinationSigningKey: string; address: string }[] = [];

    for (const { extrinsicEvents, extrinsicIndex, sourceAccount } of args.eventGroups) {
      for (let eventIndex = 0; eventIndex < extrinsicEvents.length; eventIndex += 1) {
        const event = extrinsicEvents[eventIndex];
        const isBalanceSet =
          (event.section === 'balances' || event.section === 'ownership') && event.method === 'BalanceSet';
        const isUserTransfer =
          (event.section === 'balances' || event.section === 'ownership') &&
          event.method === 'Transfer' &&
          isUserTransferEventSet(extrinsicEvents, eventIndex);
        const isCustodyTransfer = extrinsicIndex !== undefined && (isBalanceSet || isUserTransfer);
        const decoded = this.decodeEvent(event, args.specVersion, isCustodyTransfer, sourceAccount);
        const { mask } = decoded;
        if (!mask) continue;

        const eventAccounts = decoded.accounts;
        if (decoded.poolPosition) {
          const position = decoded.poolPosition;
          const key = `${position.positionManager}:${position.uniswapNftId}`;
          let beneficiary = poolBeneficiaries.get(key) ?? { parentCheckpointPosition: position };
          if (eventAccounts.length) beneficiary = { parentCheckpointPosition: position, address: eventAccounts[0] };
          poolBeneficiaries.set(key, beneficiary);

          if (beneficiary.address) {
            if (!eventAccounts.includes(beneficiary.address)) eventAccounts.push(beneficiary.address);
          } else {
            const source = beneficiary.parentCheckpointPosition;
            unresolvedPoolPositions.set(`${source.positionManager}:${source.uniswapNftId}`, source);
          }
          if (decoded.poolReplacement) {
            const replacement = decoded.poolReplacement;
            poolBeneficiaries.set(`${replacement.positionManager}:${replacement.uniswapNftId}`, beneficiary);
          }
        }
        for (const address of eventAccounts) {
          accountMasks.set(address, (accountMasks.get(address) ?? 0) | mask);
        }

        const { vaultIds } = decoded;
        for (const vaultId of vaultIds) {
          vaultMasks.set(vaultId, (vaultMasks.get(vaultId) ?? 0) | mask);
        }

        for (const bondLotId of decoded.bondLotIds) {
          bondLotMasks.set(bondLotId, (bondLotMasks.get(bondLotId) ?? 0) | mask);
        }

        for (const utxoId of decoded.bitcoinLockIds) {
          bitcoinLockMasks.set(utxoId, (bitcoinLockMasks.get(utxoId) ?? 0) | mask);
        }

        for (const destinationSigningKey of decoded.mintingAuthoritySigningKeys) {
          mintingAuthorityMasks.set(
            destinationSigningKey,
            (mintingAuthorityMasks.get(destinationSigningKey) ?? 0) | mask,
          );
        }

        if (event.section === 'vaults' && event.method === 'VaultCreated') {
          const address = eventAccounts[0];
          const vaultId = vaultIds[0];
          if (address && vaultId !== undefined) vaultOwners.push({ vaultId, address });
        }
        // Creation and ratchet events can re-establish ownership even when an
        // earlier local seed is unavailable. The old Bonds pallet also attached
        // an optional Bitcoin UTXO to BondCreated.
        if (
          (event.section === 'bitcoinLocks' ||
            (event.section === 'bitcoinFissions' && event.method === 'FissionCreated') ||
            (event.section === 'bonds' && event.method === 'BondCreated')) &&
          eventAccounts.length === 1
        ) {
          const address = eventAccounts[0];
          const utxoId = decoded.bitcoinLockIds[0];
          if (address && utxoId !== undefined) bitcoinLockOwners.push({ utxoId, address });
        }
        if (event.section === 'crosschainTransfer' && event.method === 'MintingAuthorityRegistered') {
          const address = eventAccounts[0];
          const destinationSigningKey = decoded.mintingAuthoritySigningKeys[0];
          if (address && destinationSigningKey) mintingAuthorityOwners.push({ destinationSigningKey, address });
        }
        if (event.section === 'bitcoinLocks' && event.method === 'BitcoinLockRolloverRequested') {
          const [lockId, successorLockId] = decoded.bitcoinLockIds;
          bitcoinLockSuccessors.push({ lockId, successorLockId });
        }
      }
    }

    return {
      accounts: [...accountMasks].map(([address, mask]) => ({ address, mask })),
      vaults: [...vaultMasks].map(([vaultId, mask]) => ({ vaultId, mask })),
      vaultOwners,
      bondLots: [...bondLotMasks].map(([bondLotId, mask]) => ({ bondLotId, mask })),
      stabilizerPoolPositions: [...unresolvedPoolPositions.values()],
      bitcoinLocks: [...bitcoinLockMasks].map(([utxoId, mask]) => ({ utxoId, mask })),
      bitcoinLockOwners,
      ...(bitcoinLockSuccessors.length ? { bitcoinLockSuccessors } : {}),
      mintingAuthorities: [...mintingAuthorityMasks].map(([destinationSigningKey, mask]) => ({
        destinationSigningKey,
        mask,
      })),
      mintingAuthorityOwners,
    };
  }

  private decodeEvent(
    rawEvent: IAccountActivityEvent,
    specVersion: number,
    isCustodyTransfer: boolean,
    sourceAccount?: string,
  ): IDecodedAccountActivityEvent {
    const event = toHistoricalEvent(rawEvent);
    const mask = classifyEventKind(rawEvent, event, { isCustodyTransfer });
    if (!mask) {
      return { mask, accounts: [], vaultIds: [], bondLotIds: [], bitcoinLockIds: [], mintingAuthoritySigningKeys: [] };
    }
    if (isGatewayOperationSourceEvent(rawEvent) && !sourceAccount) {
      throw new AccountActivityCoverageError(
        `${rawEvent.method} at runtime spec ${specVersion} has no signed source account`,
      );
    }
    if (!event) {
      throw new AccountActivityCoverageError(
        `${rawEvent.section}.${rawEvent.method} at runtime spec ${specVersion} does not expose complete named metadata`,
      );
    }

    let poolPosition: PoolPosition | undefined;
    let poolReplacement: PoolPosition | undefined;
    if (event.section === 'stabilizerPools') {
      if (event.method === 'PositionCheckpointed') {
        poolPosition = { positionManager: event.data.positionManager, uniswapNftId: event.data.tokenId };
      } else if ('position' in event.data) {
        poolPosition = event.data.position;
        if (event.method === 'PositionContinued') poolReplacement = event.data.replacement;
      }
    }

    return {
      mask,
      accounts: collectEventAccounts(event, specVersion, sourceAccount),
      vaultIds: collectEventVaultIds(event),
      bondLotIds:
        event.section === 'treasury' &&
        (event.method === 'BondLotFlexibilityChanged' ||
          event.method === 'BondLotBackfillChanged' ||
          event.method === 'BondLotEarningsBackfilled')
          ? [event.data.bondLotId]
          : [],
      bitcoinLockIds: collectEventBitcoinLockIds(event),
      mintingAuthoritySigningKeys: collectMintingAuthoritySigningKeys(event),
      poolPosition,
      poolReplacement,
    };
  }
}

export function classifyEvent(
  event: Pick<GenericEvent, 'data' | 'method' | 'section'>,
  options: { isCustodyTransfer?: boolean } = {},
): number {
  return classifyEventKind(event, toHistoricalEvent(event), options);
}

function classifyEventKind(
  event: Pick<GenericEvent, 'method' | 'section'>,
  historicalEvent: HistoricalEvent | null,
  options: { isCustodyTransfer?: boolean } = {},
): number {
  const { section, method } = event;
  const { isCustodyTransfer = false } = options;

  // Fee is separate from the operation category because proxy execution can make
  // the effective account and the fee-paying account different.
  if (section === 'transactionPayment' && method === 'TransactionFeePaid') return AccountActivityKind.Fee;

  if (section === 'bitcoinLocks') {
    return ignoredBitcoinLockEvents.has(method) ? 0 : AccountActivityKind.BitcoinLock;
  }
  if (section === 'bitcoinFissions') return AccountActivityKind.BitcoinLock;

  // Detection, verification and unwatching identify a lock. Global candidate
  // observations have no lock owner and are intentionally excluded.
  if (section === 'bitcoinUtxos') {
    return method === 'UtxoDetected' || method === 'UtxoVerified' || method === 'UtxoUnwatched'
      ? AccountActivityKind.BitcoinLock
      : 0;
  }
  if (section === 'bonds') {
    if (legacyBitcoinBondEvents.has(method)) return AccountActivityKind.BitcoinLock;
    if (method !== 'BondCreated') return 0;

    if (!historicalEvent || historicalEvent.section !== 'bonds' || historicalEvent.method !== 'BondCreated') {
      return AccountActivityKind.BitcoinLock;
    }
    return historicalEvent.data.utxoId === null ? 0 : AccountActivityKind.BitcoinLock;
  }

  // ChainTransfer was renamed LocalchainTransfer. TokenGateway is the older
  // external-chain pallet; CrosschainTransfer is its current replacement.
  if (section === 'chainTransfer' || section === 'localchainTransfer') {
    return localchainAccountEvents.has(method) ? AccountActivityKind.Crosschain : 0;
  }
  if (section === 'tokenGateway') {
    return tokenGatewayAccountEvents.has(method) ? AccountActivityKind.Crosschain : 0;
  }
  if (section === 'crosschainTransfer') {
    if (method === 'UniswapPurchaseAdmissionFailed' || method === 'LiquidRepaymentUnauthorized')
      return AccountActivityKind.StabilizerBuy;
    if (gatewayOperationEvents.has(method)) return AccountActivityKind.GatewayOperations;
    return crosschainAccountEvents.has(method) ? AccountActivityKind.Crosschain : 0;
  }

  if (section === 'treasuryPositions') {
    if (historicalEvent?.section !== 'treasuryPositions') return 0;
    if (historicalEvent.method === 'CollectAccrued') {
      switch (historicalEvent.data.source.type) {
        case 'Bonds':
        case 'Stakes':
          return AccountActivityKind.BondPosition;
        case 'BitcoinLiquidity':
          return AccountActivityKind.BitcoinLock;
        case 'StabilizerPools':
          return AccountActivityKind.StabilizerPool;
        case 'StabilizerBuys':
        case 'LiquidRepayments':
          return AccountActivityKind.StabilizerBuy;
        case 'Vaults':
          return AccountActivityKind.VaultRevenue;
        case 'MiningEarnings':
        case 'MiningMints':
        case 'MiningArgonots':
          return AccountActivityKind.MiningSeat;
      }
    }
    if (historicalEvent.method === 'Collected' || historicalEvent.method === 'RewardsWithheld') {
      const amounts = historicalEvent.data.amounts;
      let mask = AccountActivityKind.AccountBalance | AccountActivityKind.Transfer;
      if (amounts.bondEarnings > 0n || amounts.stakeEarnings > 0n) mask |= AccountActivityKind.BondPosition;
      if (amounts.bitcoinEarnings > 0n) mask |= AccountActivityKind.BitcoinLock;
      if (amounts.stabilizerPoolEarnings > 0n) mask |= AccountActivityKind.StabilizerPool;
      if (amounts.stabilizerBuyEarnings > 0n || amounts.liquidRepaymentEarnings > 0n)
        mask |= AccountActivityKind.StabilizerBuy;
      if (amounts.vaultEarnings > 0n) mask |= AccountActivityKind.VaultRevenue;
      if (amounts.miningEarnings > 0n || amounts.miningMints > 0n || amounts.miningMicronots > 0n)
        mask |= AccountActivityKind.MiningSeat;
      return mask;
    }
    // Funding and index allocations are global frame facts, with no account owner.
    return 0;
  }
  if (section === 'stabilizerPools') {
    if (method === 'PoolRegistered') return 0;
    return AccountActivityKind.StabilizerPool;
  }

  if (section === 'stabilizerBuys') {
    return globalStabilizerBuyEvents.has(method) ? 0 : AccountActivityKind.StabilizerBuy;
  }

  if (section === 'balances' || section === 'ownership') {
    if (!accountBalanceEvents.has(method)) return 0;
    return isCustodyTransfer ? AccountActivityKind.Transfer : AccountActivityKind.AccountBalance;
  }

  if (section === 'miningSlot') {
    // Bid capital and awarded-seat economics are deliberately separate so recovery
    // can distinguish an auction change from revenue produced during a seat term.
    if (miningBidEvents.has(method)) return AccountActivityKind.MiningBid;
    if (miningSeatEvents.has(method)) return AccountActivityKind.MiningSeat;
    return 0;
  }
  if (section === 'blockRewards') return AccountActivityKind.MiningSeat;

  if (section === 'mint') {
    // ArgonsMinted carried both sources before the runtime split the event.
    if (method === 'ArgonsMinted') {
      if (!historicalEvent || historicalEvent.section !== 'mint' || historicalEvent.method !== 'ArgonsMinted') {
        return AccountActivityKind.AccountBalance;
      }

      if (historicalEvent.data.mintType.type === 'Bitcoin') return AccountActivityKind.BitcoinMint;
      if (historicalEvent.data.mintType.type === 'Mining') return AccountActivityKind.MiningSeat;
      return AccountActivityKind.AccountBalance;
    }

    if (historicalEvent?.section === 'mint' && historicalEvent.method === 'MintError') {
      if (historicalEvent.data.mintType.type === 'Bitcoin') return AccountActivityKind.BitcoinMint;
      if (historicalEvent.data.mintType.type === 'Mining') return AccountActivityKind.MiningSeat;
    }

    // MiningMint is a global floor adjustment correlated to active seat ranges.
    // BitcoinMint names its recipient directly and remains a distinct cash-flow type.
    if (method === 'BitcoinMint') return AccountActivityKind.BitcoinMint;
    if (method === 'MiningMint') return AccountActivityKind.MiningSeat;
    return AccountActivityKind.AccountBalance;
  }

  if (section === 'vaults') {
    if (method === 'SecuritizationReserved') {
      return AccountActivityKind.VaultPosition | AccountActivityKind.VaultRevenue;
    }
    // FundsLocked changes the vault's committed capital and creates/ratchets a
    // customer's Bitcoin position, so one block can legitimately carry both bits.
    if (method === 'FundsLocked' || vaultBitcoinLockEvents.has(method)) {
      return AccountActivityKind.VaultPosition | AccountActivityKind.BitcoinLock;
    }
    if (vaultRevenueEvents.has(method)) return AccountActivityKind.VaultRevenue;
    if (vaultPositionEvents.has(method)) return AccountActivityKind.VaultPosition;
    return 0;
  }

  if (section === 'treasury') {
    // Treasury replaced the vault-owned bid pool before it introduced bond lots.
    // Keep those vault capital/revenue eras separate from the later bond lifecycle.
    if (treasuryBondPositionEvents.has(method)) return AccountActivityKind.BondPosition;
    if (treasuryVaultPositionEvents.has(method)) return AccountActivityKind.VaultPosition;
    if (treasuryVaultRevenueEvents.has(method)) return AccountActivityKind.VaultRevenue;
    return 0;
  }

  if (section === 'operationalAccounts' || section === 'providers') {
    return method.includes('Reward') ? AccountActivityKind.OperationalReward : 0;
  }

  return 0;
}

const miningBidEvents = new Set([
  'BidCommitted',
  'BidRevealed',
  'BidRejected',
  'BidLost',
  'WinningBidPriceChanged',
  'MiningBidsClosed',
  'ReleaseBidError',
  'SlotBidderAdded',
  'SlotBidderDropped',
  'SlotBidderOut',
  'SlotBidderReplaced',
]);
const ignoredBitcoinLockEvents = new Set([
  'BitcoinLockRolloverSettlementError',
  'CosignOverdueError',
  'LockExpirationError',
  'OrphanedUtxoCleanupScheduleOverflow',
  'OrphanedUtxoExpirationError',
]);
const legacyBitcoinBondEvents = new Set([
  'BitcoinBondBurned',
  'BitcoinCosignPastDue',
  'BitcoinUtxoCosignRequested',
  'BitcoinUtxoCosigned',
  'CosignOverdueError',
]);
const miningSeatEvents = new Set([
  'NewMiners',
  'ReleasedMinerSeat',
  'ReleaseMinerSeatError',
  'UnbondedMiner',
  'UnbondMinerError',
]);
const accountBalanceEvents = new Set([
  'BalanceSet',
  'Burned',
  'BurnedHeld',
  'Deposit',
  'DustLost',
  'Endowed',
  'Frozen',
  'Held',
  'Locked',
  'Minted',
  'Released',
  'ReserveRepatriated',
  'Reserved',
  'Restored',
  'Slashed',
  'Suspended',
  'Thawed',
  'Transfer',
  'TransferAndHold',
  'TransferOnHold',
  'Unlocked',
  'Unreserved',
  'Upgraded',
  'Withdraw',
]);
const localchainAccountEvents = new Set([
  'TransferFromLocalchain',
  'TransferFromLocalchainError',
  'TransferToLocalchain',
  'TransferToLocalchainExpired',
  'TransferToLocalchainRefundError',
]);
const tokenGatewayAccountEvents = new Set(['AssetReceived', 'AssetRefunded', 'AssetTeleported']);
const crosschainAccountEvents = new Set([
  'TransferOutCanceled',
  'TransferOutFinalized',
  'TransferOutReady',
  'TransferOutStarted',
  'TransferToArgonSettled',
  'TransferToArgonFromSwapSettled',
]);
// These configure or fund a cohort globally. Account history is established by
// purchase, bid, award and payout events; current auctions retain funding state.
const globalStabilizerBuyEvents = new Set([
  'ApprovedPoolChanged',
  'AuctionAllocationFailed',
  'AuctionFundingFailed',
  'AuctionOpened',
  'AuctionSettled',
  'MatchingRateChanged',
]);
const gatewayOperationEvents = new Set([
  'CouncilSignerRegistered',
  'CouncilSignerRotationQueued',
  'MintingAuthorityActivationCompleted',
  'MintingAuthorityActivationFinalized',
  'MintingAuthorityDeactivationFinalized',
  'MintingAuthorityDeactivationQueued',
  'MintingAuthorityRegistered',
  'QueueEntryApprovalReady',
  'QueueEntryApprovalRecorded',
  'TransferCollateralInvalidated',
  'TransferCollateralized',
]);
const vaultRevenueEvents = new Set([
  'BidPoolDistributed',
  'CouldNotAllocateNextBidPool',
  'CouldNotBurnBidPool',
  'CouldNotDistributeBidPool',
  'LiquidityPoolRecordingError',
  'NextBidPoolAllocated',
  'TreasuryRecordingError',
  'VaultCollected',
  'VaultRevenueUncollected',
]);
const vaultBitcoinLockEvents = new Set([
  // A canceled fund lock reverses the same vault-backed Bitcoin commitment
  // created by FundsLocked, so it belongs to that lifecycle rather than vault capital.
  'FundLockCanceled',
  'LostBitcoinCompensated',
  'ObligationBaseFeeMaturationError',
  'ObligationCanceled',
  'ObligationCompleted',
  'ObligationCompletionError',
  'ObligationCreated',
  'ObligationModified',
]);
// Creation, modification, and closure establish or change the operator's
// committed vault capital. Configuration-only changes such as xpub and terms
// updates are deliberately excluded.
const vaultPositionEvents = new Set([
  'BackfillSecuritizationReservedChanged',
  'ReservedSecuritizationSpaceChanged',
  'SecuritizationReturned',
  'VaultClosed',
  'VaultCreated',
  'VaultModified',

  // Specs 106-115 used mining-bond/bonded-ARGN events for scheduled and applied
  // capital changes before later runtimes folded them into VaultModified.
  'VaultBondedArgonsChangeScheduled',
  'VaultBondedArgonsIncreased',
  'VaultMiningBondsChangeScheduled',
  'VaultMiningBondsIncreased',

  // Specs 125+ split delayed securitization release into schedule and completion
  // events. Only successful lifecycle changes are indexed.
  'FundsReleased',
  'FundsScheduledForRelease',

  // Specs 151+ track ARGNOT committed as vault capital separately from ARGN.
  'CommittedArgonotsSet',
  'ArgonotSecuritizationSet',
  'ArgonotExitRequested',
  'ArgonotExitReleased',
  'SecuritizationExitRequested',
  'SecuritizationExitReleased',
]);
// Treasury bond lots begin at spec 151. Spec 156 replaces the event's vaultId
// with programId so one lifecycle can cover vault-backed and ARGNOT-backed lots;
// the block's runtime metadata resolves that shape change before account collection.
const treasuryBondPositionEvents = new Set([
  'BondLotBackfillChanged',
  'BondLotEarningsBackfilled',
  'BondLotFlexibilityChanged',
  'BondLotPurchased',
  'BondLotReleased',
  'BondLotReleaseScheduled',
  'CouldNotReleaseBondLot',
  'EncumberedBondMicrogonsBurned',
  'FrameVaultCapitalLocked',
]);
// Before bond lots, specs 131-150 use Treasury for the vault bid-pool capital
// lifecycle. Keep these as vault activity even though the later bond lifecycle
// lives in the same pallet.
const treasuryVaultPositionEvents = new Set([
  'BackfillBondsReservedChanged',
  'ErrorRefundingTreasuryCapital',
  'NextBidPoolCapitalLocked',
  'RefundedTreasuryCapital',
  'ReservedBondSpaceChanged',
  'VaultFunderAllocation',
  'VaultOperatorPrebond',
]);
const treasuryVaultRevenueEvents = new Set([
  'BidPoolDistributed',
  'CouldNotBurnBidPool',
  'CouldNotDistributeBidPool',
  'CouldNotFundTreasury',
]);

function collectEventAccounts(event: HistoricalEvent, specVersion: number, sourceAccount?: string): string[] {
  const accountFields = new Set(
    getHistoricalEventFieldAlternatives(specVersion, event.section, event.method).flatMap(fields => {
      return Object.entries(fields).flatMap(([name, type]) => (type.includes('AccountId') ? [name] : []));
    }),
  );
  const accounts = Object.entries(event.data).flatMap(([name, value]) => {
    return accountFields.has(name) && value !== null && value !== undefined ? [String(value)] : [];
  });

  if (event.section === 'stabilizerPools' && event.method === 'PositionCheckpointed') {
    accounts.push(event.data.checkpoint.beneficiary);
  }

  if (sourceAccount && isGatewayOperationSourceEvent(event)) accounts.push(sourceAccount);

  if (event.section === 'miningSlot' && event.method === 'NewMiners') {
    for (const miner of event.data.newMiners) {
      accounts.push(miner.accountId);

      if ('externalFundingAccount' in miner && miner.externalFundingAccount) {
        accounts.push(miner.externalFundingAccount);
      }
      if ('rewardDestination' in miner && miner.rewardDestination.type === 'Account') {
        accounts.push(miner.rewardDestination.value);
      }
      if ('rewardSharing' in miner && miner.rewardSharing) {
        accounts.push(miner.rewardSharing.accountId);
      }
    }
  }

  if (event.section === 'blockRewards' && (event.method === 'RewardCreated' || event.method === 'RewardUnlocked')) {
    accounts.push(...event.data.rewards.map(reward => reward.accountId));
  }

  if (
    event.section === 'crosschainTransfer' &&
    (event.method === 'TransferToArgonSettled' || event.method === 'TransferToArgonFromSwapSettled')
  ) {
    accounts.push(event.data.transfer.to);
  }

  return accounts;
}

function collectMintingAuthoritySigningKeys(event: HistoricalEvent): string[] {
  const { data } = event;
  return 'destinationSigningKey' in data && data.destinationSigningKey ? [data.destinationSigningKey] : [];
}

export function isGatewayOperationSourceEvent(event: Pick<GenericEvent, 'method' | 'section'>): boolean {
  return (
    event.section === 'crosschainTransfer' &&
    (event.method === 'QueueEntryApprovalRecorded' || event.method === 'QueueEntryApprovalReady')
  );
}

function collectEventVaultIds(event: HistoricalEvent): number[] {
  const { data } = event;
  if ('vaultId' in data && data.vaultId !== undefined) return [data.vaultId];
  if ('programId' in data && data.programId?.type === 'Vault') return [data.programId.value.vaultId];
  return [];
}

function collectEventBitcoinLockIds(event: HistoricalEvent): number[] {
  const { data } = event;
  const lockId = 'lockId' in data ? data.lockId : undefined;
  const utxoId = 'utxoId' in data ? data.utxoId : undefined;
  const successorLockId = 'successorLockId' in data ? data.successorLockId : undefined;
  const lockIds: number[] = [];
  for (const id of [lockId ?? utxoId, successorLockId]) {
    if (id === null || id === undefined) continue;
    const value = Number(id);
    if (!Number.isSafeInteger(value)) {
      throw new AccountActivityCoverageError(`${event.section}.${event.method} contains unsafe Bitcoin lock id ${id}`);
    }
    lockIds.push(value);
  }
  return lockIds;
}
