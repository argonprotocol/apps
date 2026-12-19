export enum ExtrinsicType {
  VaultCreate = 'VaultCreate',
  VaultModifySettings = 'VaultModifySettings',
  VaultInitialAllocate = 'VaultInitialAllocate',
  VaultIncreaseAllocation = 'VaultIncreaseAllocation',
  VaultCollect = 'VaultCollect',
  EarningsCollect = 'EarningsCollect',
  AccountCommitmentSet = 'AccountCommitmentSet',
  AccountSecurityLinkFeeWallets = 'AccountSecurityLinkFeeWallets',
  AccountCommitmentCollect = 'AccountCommitmentCollect',
  AccountCommitmentRequestWithdrawable = 'AccountCommitmentRequestWithdrawable',
  AccountCommitmentCommitWithdrawable = 'AccountCommitmentCommitWithdrawable',
  VaultSetCommittedArgonots = 'VaultSetCommittedArgonots',
  VaultSetBitcoinLockDelegate = 'VaultSetBitcoinLockDelegate',
  VaultTopUpBitcoinLockDelegate = 'VaultTopUpBitcoinLockDelegate',
  MiningBidProxySetup = 'MiningBidProxySetup',
  OperationalRegister = 'OperationalRegister',
  OperationalSetProfileName = 'OperationalSetProfileName',
  OperationalActivateAndClaim = 'OperationalActivateAndClaim',
  OperationalClaimRewards = 'OperationalClaimRewards',
  BootstrapPublishEndpoint = 'BootstrapPublishEndpoint',
  BootstrapPublishRecovery = 'BootstrapPublishRecovery',

  BitcoinRequestLock = 'BitcoinRequestLock', // LockIsProcessingOnArgon
  BitcoinLiquidCreate = 'BitcoinLiquidCreate',
  BitcoinLiquidClose = 'BitcoinLiquidClose',
  BitcoinResecuritize = 'BitcoinResecuritize',
  BitcoinRatchet = 'BitcoinRatchet',
  BitcoinRequestRelease = 'BitcoinRequestRelease', // funding UTXO enters release lifecycle on Argon
  BitcoinRequestRenewal = 'BitcoinRequestRenewal',
  VaultCosignBitcoinRelease = 'VaultCosignBitcoinRelease', // vault cosigns release request before bitcoin broadcast
  VaultCosignOrphanedUtxoRelease = 'VaultCosignOrphanedUtxoRelease',
  BitcoinOrphanedUtxoUseAsFunding = 'BitcoinOrphanedUtxoUseAsFunding', // Historical stored value.
  BitcoinOrphanedUtxoRelease = 'BitcoinOrphanedUtxoRelease',
  VaultSetFlexibleAssets = 'VaultSetBackfill', // Preserve the stored value used by existing transaction history.

  Transfer = 'Transfer',
  CrosschainTransferProve = 'CrosschainTransferProve',
  CrosschainTransferTransferOut = 'CrosschainTransferTransferOut',
  CrosschainTransferApproveCouncil = 'CrosschainTransferApproveCouncil',
  CrosschainTransferAuthorize = 'CrosschainTransferAuthorize',
  CrosschainTransferRegisterMintingAuthority = 'CrosschainTransferRegisterMintingAuthority',

  TreasuryBuyBonds = 'TreasuryBuyBonds',
  TreasuryBuyArgonotBonds = 'TreasuryBuyArgonotBonds',
  TreasuryReleaseBondLot = 'TreasuryReleaseBondLot',
  StabilizerBuyBid = 'StabilizerBuyBid',
}

export enum TransactionStatus {
  Submitted = 'Submitted',
  InBlock = 'InBlock',
  Finalized = 'Finalized',
  Error = 'Error',
  TimedOutWaitingForBlock = 'TimedOutWaitingForBlock',
}

export interface ITransactionRecord<MetadataType = any> {
  id: number; // Auto-incrementing primary key since extrinsic hash isn't implicitly unique and can overlap
  status: TransactionStatus;
  followOnTxId?: number;
  actionId?: string;
  replacesTxId?: number;
  extrinsicHash: string;
  extrinsicMethodJson: any;
  extrinsicType: ExtrinsicType;
  metadataJson: MetadataType;
  accountAddress: string;
  submittedAtTime: Date;
  submittedAtBlockHeight: number;
  submissionErrorJson: any;
  txNonce?: number;
  mortalityPeriod?: number; // Encoded block period: 0 is immortal; absent is unknown.
  txTip: bigint | undefined;
  txFeePlusTip: bigint | undefined;
  blockHeight: number | undefined;
  blockHash: string | undefined;
  blockTime: Date | undefined;
  blockExtrinsicIndex: number | undefined;
  blockExtrinsicEventsJson: any[];
  blockExtrinsicErrorJson:
    | { batchInterruptedIndex?: number; errorCode?: string; details?: string; message: string }
    | undefined;
  finalizedHeadHeight: number | undefined;
  finalizedHeadTime: Date | undefined;
  isFinalized: boolean;
  isFailureAcknowledged?: boolean;
  createdAt: Date;
  updatedAt: Date;
}
