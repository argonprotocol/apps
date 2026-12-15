import {
  Accountset,
  type ArgonClient,
  type MiningBidProxySetupMetadata,
  type MiningBidProxySetupPlan,
  type TxSigner,
} from '@argonprotocol/apps-core';
import type { SubmittableExtrinsic } from '@argonprotocol/mainchain';

import { getMainchainClient } from '../../stores/mainchain.ts';
import type { TransactionInfo } from '../TransactionInfo.ts';
import type { TransactionTracker } from '../TransactionTracker.ts';
import type { WalletKeys } from '../WalletKeys.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import { TransactionOperation, type TransactionOperationBuild } from './TransactionOperation.ts';

type MiningBidProxySetupTransaction = Extract<MiningBidProxySetupPlan, { kind: 'tx' }>['steps'][number];

type MiningBidProxySetupInput = {
  client: ArgonClient;
  fundingAccount: TxSigner;
  proxySetup: MiningBidProxySetupTransaction;
  followOnFrom?: TransactionInfo;
};

type MiningBidProxySetupBuild = TransactionOperationBuild<MiningBidProxySetupMetadata> & {
  txs: SubmittableExtrinsic[];
};

export class MiningBidProxySetup extends TransactionOperation<
  MiningBidProxySetupInput,
  MiningBidProxySetupMetadata,
  MiningBidProxySetupBuild
> {
  protected readonly extrinsicType = ExtrinsicType.MiningBidProxySetup;

  constructor(
    private readonly walletKeys: WalletKeys,
    transactionTracker: TransactionTracker,
  ) {
    super(transactionTracker);
  }

  public async plan(client?: ArgonClient) {
    client ??= await getMainchainClient(false);
    const [fundingAccount, proxyAccount] = await Promise.all([
      this.walletKeys.getMiningBotSigner(),
      this.walletKeys.getMiningBidProxySigner(),
    ]);
    const proxySetup = await new Accountset({
      client,
      fundingAccountId: fundingAccount.address,
      isProxy: true,
      subaccountRange: [],
      txSubmitter: proxyAccount,
    }).planMiningBidProxySetup({ topUpExistingProxy: true });
    return { client, fundingAccount, proxySetup };
  }

  protected getOperationKey(input: MiningBidProxySetupInput): string {
    const { fundingAccountId, proxyAccountId, phase } = input.proxySetup.metadata;
    return `${fundingAccountId}:${proxyAccountId}:${phase}`;
  }

  protected matches(input: MiningBidProxySetupInput, txInfo: TransactionInfo<MiningBidProxySetupMetadata>): boolean {
    return (
      txInfo.tx.metadataJson?.fundingAccountId === input.proxySetup.metadata.fundingAccountId &&
      txInfo.tx.metadataJson.proxyAccountId === input.proxySetup.metadata.proxyAccountId &&
      txInfo.tx.metadataJson.phase === input.proxySetup.metadata.phase
    );
  }

  protected async build(input: MiningBidProxySetupInput): Promise<MiningBidProxySetupBuild> {
    return {
      client: input.client,
      txs: [input.proxySetup.tx],
      txSigner: input.fundingAccount,
      metadata: input.proxySetup.metadata,
      followOnFrom: input.followOnFrom,
    };
  }
}
