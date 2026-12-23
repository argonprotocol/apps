import mitt, { type Emitter } from 'mitt';
import { PortfolioTab } from '../panels/interfaces/IPortfolioTab.ts';
import type { OperationalStepId } from '../stores/certificationController.ts';
import { ICurrencyKey, type BondLot } from '@argonprotocol/apps-core';
import type { IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import type { IVaultFlexibleAssetChanges } from '../lib/MyVault.ts';
import type { IMemberInvite } from '@argonprotocol/apps-router';
import type { IWalletOverlayWallet, IWalletView } from '../wallets/walletOverlayState.ts';
import type { WalletForEthereum } from '../lib/WalletForEthereum.ts';
import type { AccountAuthenticationPrompt } from '../lib/AccountSecurity.ts';
import type { IStabilizerBuyOpportunity } from '../interfaces/IStabilizerBuyPurchase.ts';
import type { IConfigServerAdd } from '../interfaces/IConfig.ts';

export type IWalletGuidanceContext = 'mining' | 'vaulting';
export type SecuritySettingsScreen = 'overview' | 'mnemonics' | 'accountSecurity' | 'serverBackup';
export type VaultingAssetSection = 'all' | 'upstream' | 'argonots' | 'bonds' | 'bitcoin';

export interface IAccountAuthenticationRequest extends AccountAuthenticationPrompt {
  resolve: VoidFunction;
  reject: (error: Error) => void;
}

export type IOperationalProfileRequest =
  | { screen: 'settings' }
  | { onSaved: VoidFunction }
  | {
      draftName: string;
      onSelect: (operatorName: string) => void;
    };

export type IWalletOverlayOptions = {
  wallet: IWalletOverlayWallet;
  view?: IWalletView;
  bitcoinChannelUuid?: string;
  bitcoinChannelVaultId?: number;
  showGuidance?: boolean;
  guidanceContext?: IWalletGuidanceContext;
};

type IBasicEmitter = {
  requestAccountAuthentication: IAccountAuthenticationRequest;
  openWalletOverlay: IWalletOverlayOptions;
  openBitcoinLockRenewalNotice: Pick<IBitcoinLockRecord, 'uuid'>;
  openBitcoinLockRenewal: Pick<IBitcoinLockRecord, 'uuid'>;
  openWalletDisconnectOverlay: { wallet: WalletForEthereum };
  ethereumWalletDisconnected: { wallet: WalletForEthereum };
  openWalletOverlayAddConnector: 'choice' | 'external';
  openVaultSettingsOverlay: void;
  openVaultingMembersOverlay: void;
  openVaultingAssetsOverlay: { section: VaultingAssetSection } | undefined;
  openVaultingArgonCapitalOverlay: { returnToInvite?: boolean } | undefined;
  openVaultingArgonotCapitalOverlay: void;
  openBotEditOverlay: void;
  openMiningCapitalOverlay: void;
  openMiningHighBidOverlay: void;
  openMiningGoalsOverlay: void;
  openMiningWinningBidsOverlay: void;
  openMiningSeatsOverlay: 'working' | 'completed' | undefined;
  openServerRemoveOverlay: void;
  openSecuritySettingsOverlay: { screen: SecuritySettingsScreen } | undefined;
  openProvisioningCompleteOverlay: void;
  openServerConnectPanel: 'replacement' | undefined;
  closeAllOverlays: void;
  openStabilizerBuyNotice: Pick<IStabilizerBuyOpportunity, 'key' | 'expiresAt'>;
  openAboutOverlay: void;
  openAddressBookOverlay: void;
  openSoftwareInfoOverlay: void;
  openJurisdictionOverlay: { setCurrencyKey: ICurrencyKey } | undefined;
  openTroubleshootingOverlay: {
    screen:
      | 'server-diagnostics'
      | 'data-and-logs-dir'
      | 'debug-package'
      | 'options-for-restart'
      | 'overview'
      | 'ssh'
      | 'missing-data-scanner';
  };
  openCheckForAppUpdatesOverlay: void;
  openWelcomeOverlay: void;

  openPortfolioPanel: PortfolioTab;

  openImportAccountOverlay: void;

  openOperationalProfileOverlay: IOperationalProfileRequest | void;
  openDiscordVerificationOverlay: void;
  openMemberInviteOverlay: { preserveDraft?: boolean; flexibleAssetChanges?: IVaultFlexibleAssetChanges } | undefined;
  openMemberDetailsOverlay: { invite: IMemberInvite };

  openVaultsOverlay: void;
  openTransactionsOverlay: void;
  openCrosschainHistoryOverlay: void;

  openVaultCollect: void;
  openAccountCommitment: void;
  openMintingAuthorityRequestOverlay: void;
  openGatewayRelayOverlay: void;
  openFlexibleAssetsOverlay:
    | {
        returnTo?: 'memberInvite' | 'onboardingSettings';
        flexibleAssetChanges?: IVaultFlexibleAssetChanges;
      }
    | undefined;
  openBitcoinUnlock: IBitcoinLockRecord;
  openBitcoinLiquidCreationOverlay: { liquidId: number } | { vaultId: number } | undefined;

  openBondPurchaseOverlay: { vaultId: number } | undefined;
  openStakePurchaseOverlay: void;

  openServerOverlay: undefined;
  openServerSettingsOverlay: void;
  openReplaceServerOverlay: IConfigServerAdd | undefined;
  openOperationalOverlay: OperationalStepId;
  openCertificationMenu: void;
  openOperationalRewardsOverlay: { screen?: 'activate' | 'congratulations' | 'claim' } | undefined;

  openUpgradeToOperationsOverlay: void;
  openWelcomeToOperationsOverlay: void;
  openUpgradeToTreasuryOverlay: void;

  openSponsorOverlay: void;
};

const basicEmitter: Emitter<IBasicEmitter> = mitt<IBasicEmitter>();

export default basicEmitter;
