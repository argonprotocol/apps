import type { AccountWithdrawalNotice, MoveToken } from '@argonprotocol/apps-core';
import type { WalletForArgon } from '../lib/WalletForArgon.ts';
import type { WalletForBitcoin } from '../lib/WalletForBitcoin.ts';
import type { WalletForEthereum } from '../lib/WalletForEthereum.ts';
import type { IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import type { ITransferProgressView } from './components/crosschainTransferView.ts';

export interface IBitcoinRenewalProgress {
  lock: IBitcoinLockRecord;
  progress: ITransferProgressView;
}

export const WALLET_MOVE_LABEL = 'MOVE';

export type IWalletSetupStep = 'choice' | 'external';
export type IWalletOverlayWallet = WalletForArgon<'argon'> | WalletForBitcoin | WalletForEthereum;
export type IWalletConnector = WalletForBitcoin | WalletForEthereum;
export type IWalletView =
  | 'main'
  | 'send'
  | 'receive'
  | 'privateKey'
  | 'unattachedBitcoinList'
  | { type: 'main'; bitcoinRenewalLockUuid: string }
  | { type: 'bitcoinRenewal'; lockUuid: string }
  | { type: 'send'; moveToken?: MoveToken }
  | { type: 'withdrawals'; asset: AccountWithdrawalNotice['asset']; returnTo?: 'send' }
  | { type: 'unattachedBitcoin'; recordId: number };
export type IWalletOverlayCenterView =
  | { type: 'main'; bitcoinRenewalLockUuid?: string }
  | { type: 'bitcoinRenewal'; lockUuid: string }
  | { type: 'send'; moveToken?: MoveToken }
  | { type: 'withdrawals'; asset: AccountWithdrawalNotice['asset']; returnTo?: 'send' }
  | { type: 'receive' }
  | { type: 'privateKey' }
  | { type: 'unattachedBitcoinList' }
  | { type: 'unattachedBitcoin'; recordId: number }
  | {
      type: 'addEthereum';
      initialStep: IWalletSetupStep;
    };

export type IWalletOverlayState = {
  centerView: IWalletOverlayCenterView;
  activeConnector?: IWalletConnector;
  showBack: boolean;
};

export function getInitialWalletOverlayState(
  activeConnector?: IWalletConnector,
  view: IWalletView = 'main',
): IWalletOverlayState {
  return {
    centerView: typeof view === 'string' ? { type: view } : view,
    activeConnector,
    showBack: false,
  };
}

export function getBitcoinDepositAttention(wallet: WalletForBitcoin | undefined): string | undefined {
  if (!wallet) return;

  const orphanCount = wallet.getUnattachedDeposits().length;
  if (orphanCount) return `${orphanCount} unattached Bitcoin deposit${orphanCount === 1 ? '' : 's'} need review`;
}

export function getUnattachedBitcoinView(wallet: WalletForBitcoin): IWalletView {
  const deposits = wallet.getUnattachedDeposits();
  if (!deposits.length) return 'main';
  if (deposits.length === 1) return { type: 'unattachedBitcoin', recordId: deposits[0].id };
  return 'unattachedBitcoinList';
}

export function getInitialAddWalletOverlayState(initialStep: IWalletSetupStep): IWalletOverlayState {
  return {
    centerView: { type: 'addEthereum', initialStep },
    showBack: false,
  };
}

export function showAddWalletInOverlay(state: IWalletOverlayState, initialStep: IWalletSetupStep): IWalletOverlayState {
  return {
    ...state,
    centerView: { type: 'addEthereum', initialStep },
    activeConnector: undefined,
    showBack: false,
  };
}

export function showWalletView(
  state: IWalletOverlayState,
  view: IWalletView,
  activeConnector: IWalletConnector | undefined,
): IWalletOverlayState {
  const centerView = typeof view === 'string' ? { type: view } : view;
  return { ...state, centerView, activeConnector, showBack: centerView.type !== 'main' };
}
