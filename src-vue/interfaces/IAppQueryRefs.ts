import type { EarningsCollect } from '../lib/EarningsCollect.ts';
import type { ArgonClient } from '@argonprotocol/apps-core';
import type { Db } from '../lib/Db.ts';
import type { IConfigQueryRef } from './IConfigQueryRef.ts';
import type { IEthereumMoveTrackerQueryRef } from './IEthereumInboundTransferTracker.ts';
import type { IMyVaultQueryRef } from './IMyVault.ts';
import type { IWalletsQueryRef } from './IWallets.ts';
import type { EthereumOutboundTransferTracker } from '../lib/EthereumOutboundTransferTracker.ts';
import type { BitcoinFissions } from '../lib/BitcoinFissions.ts';
import type BitcoinLocks from '../lib/BitcoinLocks.ts';
import type { WalletType } from '../lib/Wallet.ts';
import type { AccountHistoryRecovery } from '../e2e/AccountHistoryRecovery.ts';
import type { useFinancials } from '../stores/financials.ts';
import type { MyVault } from '../lib/MyVault.ts';
import type { ArgonBonds } from '../lib/ArgonBonds.ts';
import type { AppStartup } from '../lib/AppStartup.ts';
import type { StabilizerBuys } from '../lib/StabilizerBuys.ts';

export interface IAppQueryRefs {
  config: IConfigQueryRef;
  startup: Pick<AppStartup, 'isReady' | 'isRecoveringHistory'>;
  db: Db;
  bitcoinLocks: BitcoinLocks;
  myVault: IMyVaultQueryRef;
  collect: Pick<EarningsCollect, 'collectVault'>;
  wallets: IWalletsQueryRef;
  canSign: boolean;
  defaultArgonAddress: string;
  defaultEthereumAddress: string;
  coreEthereumAddress: string;
  overlayIsOpen: boolean;
  getBitcoinFissions(): BitcoinFissions;
  getArgonBonds(): ArgonBonds;
  getStabilizerBuys(): StabilizerBuys;
  getVaultFundingState(): ReturnType<typeof MyVault.getFundingState>;
  getEthereumMoveTracker(): IEthereumMoveTrackerQueryRef;
  getEthereumOutboundTransferTracker(): EthereumOutboundTransferTracker;
  getFinancials(): Pick<ReturnType<typeof useFinancials>, 'financialPositionAggregate'>;
  getMainchainClient(needsHistoricalAccess: boolean): Promise<ArgonClient>;
  accountHistoryRecovery: AccountHistoryRecovery;
  openWalletOverlay(walletType: WalletType.argon | WalletType.bitcoin): void;
}

export type IAppQueryFn<TResult = unknown, TArgs extends Record<string, unknown> = Record<string, never>> = (
  refs: IAppQueryRefs,
  args: TArgs,
) => TResult | Promise<TResult>;
