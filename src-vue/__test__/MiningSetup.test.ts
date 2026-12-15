import {
  MoveFrom,
  MoveTo,
  MoveToken,
  TxSigner,
  TxResult,
  type ArgonClient,
  type MiningBidProxySetupMetadata,
} from '@argonprotocol/apps-core';
import { describe, expect, it, vi } from 'vitest';

import { MiningSetupStatus, ServerType } from '../interfaces/IConfig.ts';
import { getMiningFundingState } from '../screens/mining-screen/miningFunding.ts';
import { MiningSetup, type MiningSetupInput } from '../lib/MiningSetup.ts';
import { TransactionInfo } from '../lib/TransactionInfo.ts';
import { defaultArgonOperationalReserveMicrogons, existentialDepositMicronots } from '../lib/WalletForArgon.ts';
import { ExtrinsicType } from '../lib/db/TransactionsTable.ts';
import { TxAttemptState, type TransactionTracker } from '../lib/TransactionTracker.ts';
import { BalanceTransfer, type ITransactionMoveMetadata } from '../lib/txs/Balance.transfer.ts';
import { WalletKeys } from '../lib/WalletKeys.ts';
import { WalletSecrets } from '../lib/WalletSecrets.ts';
import { signatureVerify } from '@polkadot/util-crypto';
import { MiningBidProxySetup } from '../lib/txs/MiningBidProxy.setup.ts';
import * as mainchainStore from '../stores/mainchain.ts';
import { Config } from '../lib/Config.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import type { LinkFeeWallets } from '../lib/txs/AccountSecurity.linkFeeWallets.ts';

const feeWalletLink = { load: async () => undefined, ensure: async () => undefined } as unknown as LinkFeeWallets;

it('treats setup fees as a startup budget rather than unspent capital after installation starts', () => {
  const funding = {
    hasSavedBiddingRules: true,
    miningMicrogonsOnHand: 4_000_000n,
    miningMicronotsOnHand: 10_000n,
    initialMicrogonRequirement: 1_000_000n,
    initialMicronotRequirement: 10_000n,
  };
  const before = getMiningFundingState({ ...funding, miningSetupStatus: MiningSetupStatus.Checklist });
  expect(before.requiredMicrogons).toBe(4_000_000n);
  expect(before.isFullyFunded).toBe(true);

  // The proxy receives its float and setup spends fees; the bid capital remains available.
  const afterSetup = { ...funding, miningMicrogonsOnHand: 2_990_000n };
  for (const status of [MiningSetupStatus.Installing, MiningSetupStatus.Finished]) {
    const state = getMiningFundingState({ ...afterSetup, miningSetupStatus: status });
    expect(state.requiredMicrogons).toBe(1_000_000n);
    expect(state.additionalMicrogonsNeeded).toBe(0n);
    expect(state.isFullyFunded).toBe(true);
  }
});

describe('MiningSetup', () => {
  it('publishes bootstrap and configures the proxy using the unlocked session', async () => {
    const mnemonic = 'test test test test test test test test test test test junk';
    const walletKeys = new WalletKeys(
      WalletKeys.deriveIdentity(mnemonic),
      new WalletSecrets({ encryptedMnemonic: 'synthetic-encrypted-mnemonic' }),
    );
    walletKeys.initializeSession(mnemonic);
    const db = await createTestDb();
    const config = new Config(Promise.resolve(db));
    await config.load();
    config.isServerInstalled = true;
    config.biddingRules = {
      ...config.biddingRules,
      initialMicrogonRequirement: 1_000_000n,
      initialMicronotRequirement: 1_000_000n,
    };
    config.serverDetails = {
      ...config.serverDetails,
      type: ServerType.CustomServer,
      ipAddress: '203.0.113.10',
      sshUser: 'argon',
      sshPort: 22,
    };
    const tx = { paymentInfo: async () => ({ partialFee: { toBigInt: () => 25n } }) };
    let proxyRegistered = false;
    let proxyBalance = 0n;
    const proxyAddress = (await walletKeys.getMiningBidProxySigner()).address;
    const addProxy = vi.fn(() => tx);
    const client = {
      query: {
        system: {
          account: async (address: string) => ({
            data: { free: address === proxyAddress ? proxyBalance : 10_000_000n },
          }),
        },
        proxy: {
          proxies: async () => [
            proxyRegistered ? [{ delegate: proxyAddress, proxyType: { type: 'MiningBidRealPaysFee' } }] : [],
          ],
        },
        bootstrap: {
          encryptedRecoveryPayloadByPubkey: async () => null,
          encryptedEndpointByPubkey: async () => null,
          endpointOwnerByPubkey: async () => null,
        },
      },
      tx: {
        proxy: { addProxy },
        balances: { transferAllowDeath: () => tx },
        ownership: { transferAllowDeath: () => tx },
        utility: { batchAll: () => tx },
        bootstrap: { setRecoveryPayload: () => tx, setEndpoint: () => tx },
      },
    } as unknown as ArgonClient;
    const mainchain = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client);
    const followOn = { resolve: vi.fn(), reject: vi.fn() };
    const retained: TxSigner[] = [];
    const submittedTypes: ExtrinsicType[] = [];
    const challenge = new TextEncoder().encode('synthetic mining setup');
    let funding!: ReturnType<typeof createTxInfo>;
    let proxy!: ReturnType<typeof createTxInfo>;
    const transactionTracker = {
      ...createTransactionTracker([], followOn),
      findLatestTxAttempt: async () => undefined,
      submitAndWatch: async ({
        txSigner,
        extrinsicType,
        metadata,
        followOnFrom,
      }: Parameters<TransactionTracker['submitAndWatch']>[0]) => {
        const expectedAddress =
          extrinsicType === ExtrinsicType.MiningBidProxySetup
            ? walletKeys.miningBotAddress
            : walletKeys.defaultArgonAddress;
        if (!(txSigner instanceof TxSigner)) throw new Error('Expected a wallet signer');
        expect(signatureVerify(challenge, txSigner.sign(challenge), expectedAddress).isValid).toBe(true);
        retained.push(txSigner);
        submittedTypes.push(extrinsicType);
        const submitted = createTxInfo(
          retained.length,
          extrinsicType,
          metadata,
          extrinsicType !== ExtrinsicType.Transfer,
        );
        transactionTracker.data.txInfos.push(submitted);
        if (extrinsicType === ExtrinsicType.Transfer) funding = submitted;
        else if (extrinsicType === ExtrinsicType.MiningBidProxySetup) {
          proxy = submitted;
          const { phase } = metadata as MiningBidProxySetupMetadata;
          if (phase === 'register') proxyRegistered = true;
          if (phase === 'fund') proxyBalance = 1_000_000n;
        }
        if (followOnFrom) {
          followOnFrom.tx.followOnTxId = submitted.tx.id;
          followOnFrom.registerDeferredFollowOnTx().resolve(submitted);
        }
        return submitted as unknown as TransactionInfo;
      },
    };
    const tracker = transactionTracker as unknown as TransactionTracker;
    const proxySetup = new MiningBidProxySetup(walletKeys, tracker);
    const miningSetup = new MiningSetup(walletKeys, tracker, proxySetup, config, feeWalletLink);

    try {
      const result = await miningSetup.ensure({ ...createInput(), client });
      expect(result.kind).toBe('transaction');
      if (result.kind !== 'transaction') throw new Error('Expected a setup transaction.');
      expect(result.txInfo).toBe(funding);
      expect(funding.tx.metadataJson.assetsToMove).toEqual({
        [MoveToken.ARGN]: 4_000_000n,
        [MoveToken.ARGNOT]: 1_000_000n,
      });
      expect(retained.map(signer => signer.address)).toEqual([walletKeys.defaultArgonAddress]);

      funding.finish();
      await result.waitForCompletion;

      expect(retained.map(signer => signer.address)).toEqual([
        walletKeys.defaultArgonAddress,
        walletKeys.defaultArgonAddress,
        walletKeys.defaultArgonAddress,
        walletKeys.miningBotAddress,
        walletKeys.miningBotAddress,
      ]);
      expect(submittedTypes).toEqual([
        ExtrinsicType.Transfer,
        ExtrinsicType.BootstrapPublishRecovery,
        ExtrinsicType.BootstrapPublishEndpoint,
        ExtrinsicType.MiningBidProxySetup,
        ExtrinsicType.MiningBidProxySetup,
      ]);
      expect(config.serverDetails.bootstrapEndpointSequence).toBe(1);
      expect((await db.configTable.fetchAllAsObject()).serverDetails).toContain('"bootstrapEndpointSequence": 1');
      expect(addProxy).toHaveBeenCalledWith(
        (await walletKeys.getMiningBidProxySigner()).address,
        'MiningBidRealPaysFee',
        0,
      );
      const registered = await funding.followOnTxInfo;
      expect((registered?.tx.metadataJson as MiningBidProxySetupMetadata).phase).toBe('register');
      expect((await registered?.followOnTxInfo)?.tx.id).toBe(proxy.tx.id);
    } finally {
      mainchain.mockRestore();
      await db.close();
    }
  });

  it('resumes proxy setup from a finalized funding transaction after restart', async () => {
    const funding = createTxInfo(
      1,
      ExtrinsicType.Transfer,
      {
        moveFrom: MoveFrom.DefaultArgon,
        moveTo: MoveTo.MiningBot,
        assetsToMove: { [MoveToken.ARGN]: 2_000_000n },
        workflow: 'miningSetup',
      },
      true,
    );
    const proxy = createTxInfo(
      2,
      ExtrinsicType.MiningBidProxySetup,
      { fundingAccountId: 'mining-address', proxyAccountId: 'proxy-address' },
      true,
    );
    const followOn = { resolve: vi.fn(), reject: vi.fn() };
    const transactionTracker = createTransactionTracker([funding], followOn);
    const proxySetup = createProxySetup({ kind: 'transaction', txInfo: proxy });
    const miningSetup = new MiningSetup(
      createMockWalletKeys(),
      transactionTracker as any,
      proxySetup as any,
      { biddingRules: { initialMicrogonRequirement: 1_000_000n, initialMicronotRequirement: 1_000_000n } } as any,
      feeWalletLink,
    );

    const result = await miningSetup.ensure(createInput({ miningBotMicrogons: 2_000_000n }));

    expect(result.kind).toBe('transaction');
    if (result.kind !== 'transaction') throw new Error('Expected the recovered setup transaction.');
    expect(result.txInfo).toBe(proxy);
    await result.waitForCompletion;
    expect(followOn.resolve).toHaveBeenCalledWith(proxy);
  });

  it('resumes setup from a funding transaction created before workflow metadata was added', async () => {
    const funding = createTxInfo(
      1,
      ExtrinsicType.Transfer,
      {
        moveFrom: MoveFrom.DefaultArgon,
        moveTo: MoveTo.MiningBot,
        assetsToMove: { [MoveToken.ARGN]: 2_000_000n },
      },
      true,
    );
    const proxy = createTxInfo(
      2,
      ExtrinsicType.MiningBidProxySetup,
      { fundingAccountId: 'mining-address', proxyAccountId: 'proxy-address' },
      true,
    );
    const transactionTracker = createTransactionTracker([funding]);
    const proxySetup = createProxySetup({ kind: 'transaction', txInfo: proxy });
    const miningSetup = new MiningSetup(
      createMockWalletKeys(),
      transactionTracker as any,
      proxySetup as any,
      { biddingRules: { initialMicrogonRequirement: 1_000_000n, initialMicronotRequirement: 1_000_000n } } as any,
      feeWalletLink,
    );
    const submit = vi.spyOn(getFundingTransfer(miningSetup), 'submit');

    const result = await miningSetup.ensure(createInput({ miningBotMicrogons: 2_000_000n }));

    expect(result.kind).toBe('transaction');
    if (result.kind !== 'transaction') throw new Error('Expected the recovered proxy transaction.');
    expect(result.txInfo).toBe(proxy);
    expect(submit).not.toHaveBeenCalled();
  });

  it('waits on the linked proxy transaction when restarting during phase two', async () => {
    const funding = createTxInfo(
      1,
      ExtrinsicType.Transfer,
      {
        moveFrom: MoveFrom.DefaultArgon,
        moveTo: MoveTo.MiningBot,
        assetsToMove: { [MoveToken.ARGN]: 2_000_000n },
        workflow: 'miningSetup',
      },
      true,
    );
    const proxy = createTxInfo(2, ExtrinsicType.MiningBidProxySetup, {
      fundingAccountId: 'mining-address',
      proxyAccountId: 'proxy-address',
    });
    funding.tx.followOnTxId = proxy.tx.id;
    funding.tx.followOnTxId = proxy.tx.id;
    funding.registerDeferredFollowOnTx().resolve(proxy);
    const proxySetup = createProxySetup();
    const miningSetup = new MiningSetup(
      createMockWalletKeys(),
      createTransactionTracker([funding, proxy]) as any,
      proxySetup as any,
      { biddingRules: { initialMicrogonRequirement: 1_000_000n, initialMicronotRequirement: 1_000_000n } } as any,
      feeWalletLink,
    );

    const result = await miningSetup.ensure(createInput({ miningBotMicrogons: 2_000_000n }));

    expect(result.kind).toBe('transaction');
    if (result.kind !== 'transaction') throw new Error('Expected the recovered setup transaction.');
    expect(proxySetup.plan).not.toHaveBeenCalled();

    proxy.finish();
    await result.waitForCompletion;
  });

  it('retries a failed linked proxy transaction after restart', async () => {
    const funding = createTxInfo(
      1,
      ExtrinsicType.Transfer,
      {
        moveFrom: MoveFrom.DefaultArgon,
        moveTo: MoveTo.MiningBot,
        assetsToMove: { [MoveToken.ARGN]: 2_000_000n },
        workflow: 'miningSetup',
      },
      true,
    );
    const failedProxy = createTxInfo(
      2,
      ExtrinsicType.MiningBidProxySetup,
      { fundingAccountId: 'mining-address', proxyAccountId: 'proxy-address' },
      true,
    );
    failedProxy.txResult.extrinsicError = new Error('Proxy setup failed.');
    Object.assign(failedProxy.tx, { blockExtrinsicErrorJson: { message: 'Proxy setup failed.' } });
    const replacementProxy = createTxInfo(
      3,
      ExtrinsicType.MiningBidProxySetup,
      { fundingAccountId: 'mining-address', proxyAccountId: 'proxy-address' },
      true,
    );
    funding.tx.followOnTxId = failedProxy.tx.id;
    funding.tx.followOnTxId = failedProxy.tx.id;
    funding.registerDeferredFollowOnTx().resolve(failedProxy);
    const proxySetup = createProxySetup({ kind: 'transaction', txInfo: replacementProxy });
    const followOn = { resolve: vi.fn(), reject: vi.fn() };
    const miningSetup = new MiningSetup(
      createMockWalletKeys(),
      createTransactionTracker([funding, failedProxy], followOn) as any,
      proxySetup as any,
      { biddingRules: { initialMicrogonRequirement: 1_000_000n, initialMicronotRequirement: 1_000_000n } } as any,
      feeWalletLink,
    );

    const result = await miningSetup.ensure(createInput({ miningBotMicrogons: 2_000_000n }));

    expect(result.kind).toBe('transaction');
    if (result.kind !== 'transaction') throw new Error('Expected the replacement proxy transaction.');
    expect(result.txInfo).toBe(replacementProxy);
  });

  it('can retry proxy setup after the funding post-processor was blocked', async () => {
    const funding = createTxInfo(
      1,
      ExtrinsicType.Transfer,
      {
        moveFrom: MoveFrom.DefaultArgon,
        moveTo: MoveTo.MiningBot,
        assetsToMove: { [MoveToken.ARGN]: 2_000_000n },
        workflow: 'miningSetup',
      },
      true,
    );
    const proxy = createTxInfo(
      2,
      ExtrinsicType.MiningBidProxySetup,
      { fundingAccountId: 'mining-address', proxyAccountId: 'proxy-address' },
      true,
    );
    const followOn = { resolve: vi.fn(), reject: vi.fn() };
    const proxySetup = createProxySetup();
    proxySetup.plan.mockRejectedValueOnce(new Error('Mining account needs more ARGN.'));
    proxySetup.submit.mockResolvedValueOnce(proxy);
    proxySetup.plan.mockResolvedValueOnce({
      client: {},
      fundingAccount: {},
      proxySetup: { kind: 'tx', steps: [{ tx: {}, metadata: { phase: 'fund' } }] },
    });
    const miningSetup = new MiningSetup(
      createMockWalletKeys(),
      createTransactionTracker([funding], followOn) as any,
      proxySetup as any,
      { biddingRules: { initialMicrogonRequirement: 1_000_000n, initialMicronotRequirement: 1_000_000n } } as any,
      feeWalletLink,
    );

    const mainchain = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({} as ArgonClient);
    try {
      getFundingTransfer(miningSetup).resume(funding as unknown as TransactionInfo<ITransactionMoveMetadata>);
      await expect(funding.waitForPostProcessing).rejects.toThrow('Mining account needs more ARGN.');

      const result = await miningSetup.ensure(createInput({ miningBotMicrogons: 2_000_000n }));

      expect(result.kind).toBe('transaction');
      if (result.kind !== 'transaction') throw new Error('Expected the proxy setup transaction.');
      expect(result.txInfo).toBe(proxy);
    } finally {
      mainchain.mockRestore();
    }
  });

  it.for([
    { balance: 4_000_000n, setupFeesPaid: false, proxyReady: true },
    { balance: 2_990_000n, setupFeesPaid: true, proxyReady: true },
    { balance: 2_990_000n, setupFeesPaid: true, proxyReady: false },
  ])('checks proxy readiness with $balance remaining ($proxyReady)', async ({ balance, setupFeesPaid, proxyReady }) => {
    const proxySetup = createProxySetup({ kind: 'ready' });
    if (!proxyReady) {
      proxySetup.plan.mockResolvedValue({
        client: {},
        fundingAccount: {},
        proxySetup: { kind: 'insufficientFunds', error: 'Proxy setup requires funding.' },
      });
    }
    const miningSetup = new MiningSetup(
      createMockWalletKeys(),
      createTransactionTracker([]) as any,
      proxySetup as any,
      { biddingRules: { initialMicrogonRequirement: 1_000_000n, initialMicronotRequirement: 1_000_000n } } as any,
      feeWalletLink,
    );
    const submit = vi.spyOn(getFundingTransfer(miningSetup), 'submit');

    const input = createInput({ miningBotMicrogons: balance, miningBotMicronots: 1_000_000n });
    if (setupFeesPaid) {
      Object.assign(input.defaultWallet, {
        availableMicrogons: defaultArgonOperationalReserveMicrogons,
        availableMicronots: existentialDepositMicronots,
      });
    }
    const result = await miningSetup.ensure(input);

    expect(result.kind).toBe(proxyReady ? 'ready' : 'blocked');
    expect(submit).not.toHaveBeenCalled();
  });
});

function createInput(options: { miningBotMicrogons?: bigint; miningBotMicronots?: bigint } = {}): MiningSetupInput {
  return {
    defaultWallet: {
      availableMicrogons: defaultArgonOperationalReserveMicrogons + 5_000_000n,
      availableMicronots: existentialDepositMicronots + 2_000_000n,
    },
    miningBotWallet: {
      availableMicrogons: options.miningBotMicrogons ?? 0n,
      reservedMicrogons: 0n,
      availableMicronots: options.miningBotMicronots ?? 0n,
      reservedMicronots: 0n,
    },
    config: {
      biddingRules: {
        initialMicrogonRequirement: 1_000_000n,
        initialMicronotRequirement: 1_000_000n,
      },
    },
    client: {},
  } as unknown as MiningSetupInput;
}

function getFundingTransfer(miningSetup: MiningSetup): BalanceTransfer {
  return (miningSetup as unknown as { fundingTransfer: BalanceTransfer }).fundingTransfer;
}

function createProxySetup(result?: { kind: string; txInfo?: unknown; error?: string }) {
  const ready = { client: {}, fundingAccount: {}, proxySetup: { kind: 'ready' } };
  const plan = vi.fn().mockResolvedValue(ready);
  if (result?.kind === 'transaction') {
    plan.mockResolvedValueOnce({
      ...ready,
      proxySetup: { kind: 'tx', steps: [{ tx: {}, metadata: { phase: 'fund' } }] },
    });
  }
  return { load: vi.fn().mockResolvedValue(undefined), plan, submit: vi.fn().mockResolvedValue(result?.txInfo) };
}

function createTransactionTracker(txInfos: any[], followOn = { resolve: vi.fn(), reject: vi.fn() }) {
  return {
    data: { txInfos },
    pendingBlockTxInfosAtLoad: [],
    load: vi.fn().mockResolvedValue(undefined),
    findLatestTxInfo: (matches: (info: any) => boolean) =>
      txInfos.filter(matches).at(-1) as TransactionInfo | undefined,
    getTxAttemptState: vi.fn().mockResolvedValue(TxAttemptState.Pending),
    createIntentForFollowOnTx: vi.fn((parent: TransactionInfo) => {
      const published = parent.registerDeferredFollowOnTx();
      return {
        resolve: (child?: TransactionInfo) => {
          parent.tx.followOnTxId = child?.tx.id;
          published.resolve(child);
          followOn.resolve(child);
        },
        reject: (error: Error) => {
          published.reject(error);
          followOn.reject(error);
        },
      };
    }),
  };
}

function createTxInfo(id: number, extrinsicType: ExtrinsicType, metadataJson: any, finalized = false) {
  const txResult = new TxResult({
    signedHash: `0x${id}`,
    method: {},
    nonce: id,
    accountAddress: 'mining-address',
    submittedTime: new Date(),
    submittedAtBlockNumber: 1,
  });
  const info = new TransactionInfo<typeof metadataJson>({
    tx: { id, extrinsicType, accountAddress: 'mining-address', metadataJson, isFinalized: finalized } as any,
    txResult,
  });
  const finish = () => {
    info.tx.isFinalized = true;
    txResult.blockHash = new Uint8Array([1]);
    txResult.blockNumber = 1;
    void txResult.setFinalized({} as ArgonClient);
  };
  if (finalized) finish();
  return Object.assign(info, { finish });
}
