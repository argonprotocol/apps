import { ensureOperationalAccountRegistered } from '../lib/OperationalAccount.ts';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import {
  BlockWatch,
  Currency,
  Accountset,
  buildFeeWalletLink,
  buildSetAccountCommitment,
  MainchainClients,
  readAccountCommitment,
  readAccountCommitmentProgramState,
  resolveAccountCommitmentDefaultAccount,
  TxSubmitter,
  Vault,
  targetVaultDelegateBalance,
  type IAllVaultStats,
  type ArgonClient,
} from '@argonprotocol/apps-core';
import {
  startArgonTestNetwork,
  type StartedArgonTestNetwork,
} from '@argonprotocol/apps-core/__test__/startArgonTestNetwork.ts';
import { expectedRuntimeSpec, integrationAccountUri } from '@argonprotocol/apps-core/__test__/integrationNetwork.ts';
import { submitAndFinalize, sudoSubmitAndFinalize } from '@argonprotocol/apps-core/__test__/helpers/mainchain.ts';
import { waitFor } from '@argonprotocol/apps-core/__test__/helpers/waitFor.ts';
import { createTestDb } from './helpers/db.ts';
import { createTestWallet } from './helpers/wallet.ts';
import { getFinalizedClient, setMainchainClients } from '../stores/mainchain.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import type { TransactionInfo } from '../lib/TransactionInfo.ts';
import { SetAccountCommitment, type SetAccountCommitmentMetadata } from '../lib/txs/AccountCommitment.set.ts';
import { RequestWithdrawableFunds } from '../lib/txs/AccountCommitment.requestWithdrawable.ts';
import { CommitWithdrawableFunds } from '../lib/txs/AccountCommitment.commitWithdrawable.ts';
import { BalanceTransfer } from '../lib/txs/Balance.transfer.ts';
import { MoveFrom, MoveTo, MoveToken } from '@argonprotocol/apps-core';
import { u8aToHex } from '@argonprotocol/mainchain';
import { ExtrinsicType, TransactionsTable, TransactionStatus } from '../lib/db/TransactionsTable.ts';
import { LinkFeeWallets } from '../lib/txs/AccountSecurity.linkFeeWallets.ts';
import { AccountCommitmentCollect } from '../lib/txs/AccountCommitment.collect.ts';
import { EarningsCollect } from '../lib/EarningsCollect.ts';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import {
  createBitcoinLocksClientHarness,
  cleanupBitcoinLocksClientHarness,
  defaultVaultSetup,
} from './helpers/bitcoinLocksHarness.ts';
import { certifyDevAccount } from '../../dev/certification.ts';
import { MiningSetup } from '../lib/MiningSetup.ts';
import { MiningBidProxySetup } from '../lib/txs/MiningBidProxy.setup.ts';
import { Config } from '../lib/Config.ts';
import { Vaults } from '../lib/Vaults.ts';
import { GlobalCouncil } from '../lib/GlobalCouncil.ts';
import { MintingAuthorities } from '../lib/MintingAuthorities.ts';
import { DEFAULT_MASTER_XPUB_PATH, MyVault } from '../lib/MyVault.ts';
import { BitcoinNetwork } from '@argonprotocol/bitcoin';
import bs58check from 'bs58check';
import BigNumber from 'bignumber.js';
import type { SubmittableExtrinsic } from '@argonprotocol/mainchain';

describe('account commitment command across deployed and next runtimes', { tags: ['isolated-argon-network'] }, () => {
  let network: StartedArgonTestNetwork;
  let clients: MainchainClients;
  let client: ArgonClient;
  let blockWatch: BlockWatch;
  let tracker: TransactionTracker;
  let db: Awaited<ReturnType<typeof createTestDb>>;

  beforeAll(async () => {
    network = await startArgonTestNetwork(`commitment-set-${randomUUID()}`, {
      profiles: ['bob'],
      ticksBetweenSlots: 1_000_000,
    });
    clients = new MainchainClients(network.archiveUrl, () => false);
    setMainchainClients(clients);
    client = await clients.get(false);
  }, 240_000);

  afterAll(async () => {
    await tracker?.shutdown();
    blockWatch?.destroy();
    await db?.close();
    await clients?.disconnect();
    await network?.stop();
  });

  it.skipIf(expectedRuntimeSpec !== 165)(
    'publishes notice-only enrollment, reduction and zero-day opt-out from finalized transactions',
    async () => {
      const { walletKeys } = createTestWallet(
        integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, 'notice-only'),
      );
      const txSigner = await walletKeys.getDefaultArgonSigner();
      const db = await createTestDb();
      const blockWatch = new BlockWatch(clients);
      const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
      const wallets = new WalletsForArgon({
        walletKeys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency: new Currency(clients),
      });
      const operation = new SetAccountCommitment(walletKeys, tracker, wallets);
      try {
        if ((await readAccountCommitmentProgramState(await getFinalizedClient(client))) === 'Inactive') {
          const activation = await sudoSubmitAndFinalize(client, client.tx.accountCommitments.activate());
          if (activation.extrinsicError) throw activation.extrinsicError;
        }
        const history = await client.query.accountCommitments.investmentHistoryBackfilledToBlock();
        if (history) {
          const imported = await sudoSubmitAndFinalize(
            client,
            client.tx.accountCommitments.importInvestment(history, [], true),
          );
          if (imported.extrinsicError) throw imported.extrinsicError;
        }
        await sudoSubmitAndFinalize(client, client.tx.balances.forceSetBalance(txSigner.address, 100_000_000n));
        const input = {
          client,
          txSigner,
          terms: { noticeFrames: 90 },
          withdrawableArgons: 0n,
          withdrawableArgonots: 0n,
        };
        await expect(operation.prepare({ ...input, withdrawableArgons: 1n })).rejects.toThrow(
          'Starting-capital exclusions',
        );
        expect(await db.transactionsTable.fetchAll()).toHaveLength(0);
        for (const terms of [{ noticeFrames: 90 }, { noticeFrames: 45 }, null]) {
          const transaction = await operation.submit({ ...input, terms });
          await transaction.waitForPostProcessing;
          const published = wallets.data.commitmentSnapshots.get(txSigner.address);
          expect(published?.status).toBe('ready');
          if (published?.status !== 'ready') throw new Error('Finalized commitment was not published');
          expect(published.treasuryFullRewardNoticeFrames).toBe(90);
          expect(published.currentTerms).toEqual({ noticeFrames: 90 });
          expect(published.rewardShareParts).toBe(1_000_000);
          if (terms?.noticeFrames === 45) expect(published.pendingChange?.requestedTerms).toEqual(terms);
          if (terms === null) expect(published.pendingChange?.requestedTerms).toBeNull();
        }
        const records = await db.transactionsTable.fetchAll();
        expect(records.every(record => record.status === TransactionStatus.Finalized)).toBe(true);
        expect(records.map(record => (record.metadataJson as SetAccountCommitmentMetadata).terms)).toEqual([
          null,
          { noticeFrames: 45 },
          { noticeFrames: 90 },
        ]);
      } finally {
        await wallets.close();
        await tracker.shutdown();
        blockWatch.destroy();
        await db.close();
      }
    },
  );

  it.skipIf(expectedRuntimeSpec !== 165)(
    'registers committed wallets atomically and completes an existing operator association',
    async () => {
      const { walletKeys } = createTestWallet(
        integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, 'independent-operator'),
      );
      const signer = await walletKeys.getDefaultArgonSigner();
      const knownWallets = await Promise.all([
        walletKeys.getOperationalSigner(),
        walletKeys.getMiningBotSigner(),
        walletKeys.getVaultDelegateSigner(),
        walletKeys.getMiningBidProxySigner(),
      ]);
      const db = await createTestDb();
      const blockWatch = new BlockWatch(clients);
      const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
      const wallets = new WalletsForArgon({
        walletKeys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency: new Currency(clients),
      });
      const linkFeeWallets = new LinkFeeWallets(walletKeys, tracker);
      try {
        const history = await client.query.accountCommitments.investmentHistoryBackfilledToBlock();
        if (history)
          await sudoSubmitAndFinalize(client, client.tx.accountCommitments.importInvestment(history, [], true));
        if ((await readAccountCommitmentProgramState(await getFinalizedClient(client))) === 'Inactive') {
          await sudoSubmitAndFinalize(client, client.tx.accountCommitments.activate());
        }
        // Seed certification prerequisites only. Registration must create every financial association itself.
        const thresholds = client.raw.consts.operationalAccounts;
        const position = client.registry.createType('PalletTreasuryPositionsPosition', {
          bondPrincipal: thresholds.minimumBonds.toBigInt(),
          quantities: { fissionLiquidity: thresholds.minimumBitcoin.toBigInt() },
        });
        const transfers = client.registry.createType('ArgonPrimitivesGatewayAccountTransferTotals', {
          microgonsIn: thresholds.minimumUniswapTransfer.toBigInt(),
          argonTransfersInCount: 1,
        });
        const seeded = await sudoSubmitAndFinalize(
          client,
          client.tx.utility.batchAll([
            client.tx.balances.forceSetBalance(signer.address, 100_000_000n),
            ...knownWallets.map(wallet => client.tx.balances.forceSetBalance(wallet.address, 20_000_000n)),
            client.tx.system.setStorage([
              [client.query.treasuryPositions.positionsByAccount.key(signer.address), position.toHex()],
              [client.query.crosschainTransfer.transferTotalsByAccount.key(signer.address), transfers.toHex()],
              [
                client.query.operationalAccounts.isOperationalAccountInviteOnly.key(),
                client.registry.createType('bool', false).toHex(),
              ],
            ]),
          ]),
        );
        if (seeded.extrinsicError) throw seeded.extrinsicError;
        for (const wallet of [signer, ...knownWallets]) {
          const commitment = await submitAndFinalize(
            client,
            buildSetAccountCommitment({
              client,
              terms: { noticeFrames: 90 },
              withdrawableArgons: 0n,
              withdrawableArgonots: 0n,
            }),
            wallet,
          );
          if (commitment.extrinsicError) throw commitment.extrinsicError;
          const before = await readAccountCommitment(await getFinalizedClient(client), wallet.address);
          expect(before.status).toBe('ready');
          if (before.status === 'ready') expect(before.currentTerms?.noticeFrames).toBe(90);
        }
        const feeBalances = new Map(
          await Promise.all(
            knownWallets.map(
              async wallet => [wallet.address, (await client.query.system.account(wallet.address)).data.free] as const,
            ),
          ),
        );
        for (const wallet of knownWallets)
          expect(await resolveAccountCommitmentDefaultAccount(client, wallet.address)).toBe(wallet.address);
        await wallets.load();
        const registrationInput = {
          client,
          walletKeys,
          accessProof: null,
          availableMicrogons: 100_000_000n,
          transactionTracker: tracker,
          linkFeeWallets,
        };
        const registration = await ensureOperationalAccountRegistered(registrationInput);
        if (!registration) throw new Error('Expected one signup for independent wallets');
        await registration.waitForPostProcessing;
        for (const wallet of knownWallets) {
          expect(await resolveAccountCommitmentDefaultAccount(client, wallet.address)).toBe(signer.address);
          expect((await client.query.system.account(wallet.address)).data.free).toBe(feeBalances.get(wallet.address));
          expect(
            (await client.query.accountCommitments.commitmentsByDefaultAccount(wallet.address)).commitment,
          ).toBeNull();
        }
        await waitFor(30_000, 'mounted operator commitment publication', () => {
          const snapshot = wallets.data.commitmentSnapshots.get(signer.address);
          return snapshot?.status === 'ready' && snapshot.isOperator && snapshot.currentTerms?.noticeFrames === 365;
        });
        const records = await db.transactionsTable.fetchAll();
        expect(records.map(record => [record.extrinsicType, record.status])).toEqual([
          [ExtrinsicType.OperationalRegister, TransactionStatus.Finalized],
        ]);
        expect(await ensureOperationalAccountRegistered(registrationInput)).toBeUndefined();

        // Only empty wallets may leave a group. Then restore a funded, independently committed fee wallet.
        const proxy = await walletKeys.getMiningBidProxySigner();
        const emptied = await sudoSubmitAndFinalize(client, client.tx.balances.forceSetBalance(proxy.address, 0n));
        if (emptied.extrinsicError) throw emptied.extrinsicError;
        const authorization = {
          group: signer.address,
          nonce: await client.query.accountSecurity.nextNonce(signer.address),
          expiresAt: (await client.rpc.chain.getHeader()).number.toNumber() + 64,
          policyHash: client.registry.createType('Option<PalletAccountSecurityPolicy>', null).hash.toHex(),
        };
        const beforeUnlink = wallets.data.commitmentSnapshots;
        const unlinked = await submitAndFinalize(
          client,
          client.tx.accountSecurity.unlinkAccounts(signer.address, [proxy.address], authorization, []),
          signer,
        );
        if (unlinked.extrinsicError) throw unlinked.extrinsicError;
        const unlinkBlock = (await client.rpc.chain.getHeader(await unlinked.waitForFinalizedBlock)).number.toNumber();
        await waitFor(
          30_000,
          'mounted wallet publishes the unlink block',
          () =>
            wallets.data.commitmentSnapshots !== beforeUnlink &&
            (wallets.data.commitmentObservation?.blockNumber ?? 0) >= unlinkBlock,
        );
        expect(await resolveAccountCommitmentDefaultAccount(client, proxy.address)).toBe(proxy.address);
        const funded = await sudoSubmitAndFinalize(
          client,
          client.tx.balances.forceSetBalance(proxy.address, 20_000_000n),
        );
        if (funded.extrinsicError) throw funded.extrinsicError;
        const commitment = await submitAndFinalize(
          client,
          buildSetAccountCommitment({
            client,
            terms: { noticeFrames: 90 },
            withdrawableArgons: 0n,
            withdrawableArgonots: 0n,
          }),
          proxy,
        );
        if (commitment.extrinsicError) throw commitment.extrinsicError;
        const proxyBalance = (await client.query.system.account(proxy.address)).data.free;
        const beforeCompletion = wallets.data.commitmentSnapshots;
        const completion = await ensureOperationalAccountRegistered(registrationInput);
        if (!completion) throw new Error('Existing operator must complete the missing association');
        expect(completion.tx.extrinsicType).toBe(ExtrinsicType.AccountSecurityLinkFeeWallets);
        await completion.waitForPostProcessing;
        await waitFor(
          30_000,
          'mounted wallet publishes the association block',
          () =>
            wallets.data.commitmentSnapshots !== beforeCompletion &&
            (wallets.data.commitmentObservation?.blockNumber ?? 0) >= completion.tx.blockHeight!,
        );
        expect(await resolveAccountCommitmentDefaultAccount(client, proxy.address)).toBe(signer.address);
        expect((await client.query.system.account(proxy.address)).data.free).toBe(proxyBalance);
        expect(await ensureOperationalAccountRegistered(registrationInput)).toBeUndefined();
        const finalRecord = await readAccountCommitment(await getFinalizedClient(client), signer.address);
        expect(finalRecord.status).toBe('ready');
        if (finalRecord.status === 'ready') expect(finalRecord.currentTerms?.noticeFrames).toBe(365);
        const completedRecords = await db.transactionsTable.fetchAll();
        expect(
          completedRecords.filter(record => record.extrinsicType === ExtrinsicType.OperationalRegister),
        ).toHaveLength(1);
      } finally {
        await wallets.close();
        await tracker.shutdown();
        blockWatch.destroy();
        await db.close();
      }
    },
  );

  it.skipIf(expectedRuntimeSpec !== 164)(
    'gates the old runtime, then enrolls and serves reduced terms after candidate activation',
    async () => {
      expect(client.runtimeVersion.specVersion.toNumber()).toBe(expectedRuntimeSpec);
      const { walletKeys } = createTestWallet(
        integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, 'committer'),
      );
      const txSigner = await walletKeys.getDefaultArgonSigner();
      db = await createTestDb();
      blockWatch = new BlockWatch(clients);
      tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
      const wallets = new WalletsForArgon({
        walletKeys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency: new Currency(clients),
      });
      const operation = new SetAccountCommitment(walletKeys, tracker, wallets);
      const requestWithdrawable = new RequestWithdrawableFunds(tracker);
      const commitWithdrawable = new CommitWithdrawableFunds(tracker);
      const terms = { noticeFrames: 365, exitCirculation: 1_000_000_000_000n * 1_000_000n };
      const input = { client, txSigner, terms, withdrawableArgons: 20_000_000n, withdrawableArgonots: 0n };
      const otherWallet = createTestWallet(
        integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, 'other-committer'),
      );
      await expect(
        operation.prepare({ ...input, txSigner: await otherWallet.walletKeys.getDefaultArgonSigner() }),
      ).rejects.toThrow('this wallet’s default Argon account');

      if (expectedRuntimeSpec === 162) {
        await expect(operation.prepare(input)).rejects.toThrow('require a runtime update');
        await expect(requestWithdrawable.prepare({ client, txSigner, asset: 'Argon', amount: 1n })).rejects.toThrow(
          'require a runtime update',
        );
        await expect(commitWithdrawable.prepare({ client, txSigner, asset: 'Argon', amount: 1n })).rejects.toThrow(
          'require a runtime update',
        );
        expect(await db.transactionsTable.fetchAll()).toHaveLength(0);
        return;
      }

      await expect(operation.prepare(input)).rejects.toThrow('not active yet');
      const activation = await sudoSubmitAndFinalize(client, client.tx.accountCommitments.activate());
      if (activation.extrinsicError) throw activation.extrinsicError;

      const historyFromBlock = await client.query.accountCommitments.investmentHistoryBackfilledToBlock();
      if (historyFromBlock === null) throw new Error('Candidate runtime has no investment history start block');
      if (historyFromBlock !== 0) {
        await expect(operation.prepare(input)).rejects.toThrow('Investment history import is still running');
        const importResult = await sudoSubmitAndFinalize(
          client,
          client.tx.accountCommitments.importInvestment(historyFromBlock, [], true),
        );
        if (importResult.extrinsicError) throw importResult.extrinsicError;
      }
      const funding = await sudoSubmitAndFinalize(
        client,
        client.tx.balances.forceSetBalance(txSigner.address, 100_000_000n),
      );
      if (funding.extrinsicError) throw funding.extrinsicError;

      const prepared = await operation.prepare(input);
      expect(prepared.canAfford).toBe(true);
      expect(prepared.preview.effectiveTerms).toEqual(terms);
      await expect(operation.submit({ ...input, terms: { ...terms, noticeFrames: 364 } }, prepared)).rejects.toThrow(
        'does not match this request',
      );
      expect(await db.transactionsTable.fetchAll()).toHaveLength(0);
      const enrolled = await operation.submit(input, prepared);
      expect(
        operation.getPending({
          ...input,
          terms: { exitCirculation: terms.exitCirculation, noticeFrames: terms.noticeFrames },
        })?.tx.id,
      ).toBe(enrolled.tx.id);
      await enrolled.waitForPostProcessing;

      const afterEnrollment = await readAccountCommitment(await getFinalizedClient(client), txSigner.address);
      expect(afterEnrollment.status).toBe('ready');
      if (afterEnrollment.status !== 'ready') throw new Error('Enrollment snapshot was not ready');
      expect(afterEnrollment.currentTerms).toEqual(terms);
      expect(afterEnrollment.hasEnrolled).toBe(true);
      expect(afterEnrollment.held.Argon).toEqual({ total: 20_000_000n, eligible: 20_000_000n });

      const currentCirculation = afterEnrollment.circulationAtFrameStart ?? 0n;
      const reducedTerms = {
        noticeFrames: 30,
        exitCirculation: (currentCirculation + terms.exitCirculation) / 2n,
      };
      const revised = await operation.submit({ ...input, terms: reducedTerms, withdrawableArgons: 0n });
      await revised.waitForPostProcessing;

      const afterReduction = await readAccountCommitment(await getFinalizedClient(client), txSigner.address);
      expect(afterReduction.status).toBe('ready');
      if (afterReduction.status !== 'ready') throw new Error('Reduced terms snapshot was not ready');
      expect(afterReduction.pendingChange).toMatchObject({ kind: 'replace', requestedTerms: reducedTerms });
      expect(afterReduction.currentTerms?.exitCirculation).toBe(terms.exitCirculation);

      const requestInput = { client, txSigner, asset: 'Argon' as const, amount: 10_000_000n };
      const preparedRequest = await requestWithdrawable.prepare(requestInput);
      expect(preparedRequest.maturesAtFrame).toBe(
        preparedRequest.snapshot.frameId + preparedRequest.snapshot.currentTerms!.noticeFrames,
      );
      expect(preparedRequest.canAfford).toBe(true);
      const requested = await requestWithdrawable.submit(requestInput, preparedRequest);
      await requested.waitForPostProcessing;

      const afterRequest = await readAccountCommitment(await getFinalizedClient(client), txSigner.address);
      expect(afterRequest.status).toBe('ready');
      if (afterRequest.status !== 'ready') throw new Error('Request snapshot was not ready');
      expect(afterRequest.held.Argon.total).toBe(30_000_000n);
      expect(afterRequest.notices).toContainEqual(
        expect.objectContaining({
          asset: 'Argon',
          amount: requestInput.amount,
          maturesAtFrame: preparedRequest.maturesAtFrame,
          eligibleNow: false,
        }),
      );

      const commitInput = { client, txSigner, asset: 'Argon' as const, amount: 4_000_000n };
      const preparedCommit = await commitWithdrawable.prepare(commitInput);
      expect(preparedCommit.consumedNotices).toEqual([
        { maturesAtFrame: preparedRequest.maturesAtFrame, amount: commitInput.amount },
      ]);
      await expect(commitWithdrawable.prepare({ ...commitInput, amount: 31_000_000n })).rejects.toThrow(
        'exceeds this account’s held funds',
      );
      const committed = await commitWithdrawable.submit(commitInput, preparedCommit);
      await committed.waitForPostProcessing;

      const afterCommit = await readAccountCommitment(await getFinalizedClient(client), txSigner.address);
      expect(afterCommit.status).toBe('ready');
      if (afterCommit.status !== 'ready') throw new Error('Recommitment snapshot was not ready');
      expect(afterCommit.held.Argon.total).toBe(26_000_000n);
      expect(afterCommit.held.Argon.eligible).toBe(20_000_000n);
      expect(afterCommit.notices).toContainEqual(
        expect.objectContaining({
          asset: 'Argon',
          amount: 6_000_000n,
          maturesAtFrame: preparedRequest.maturesAtFrame,
        }),
      );
      // Held principal can fund an external transfer; the network fee still comes from free ARGN.
      const reducedFree = await sudoSubmitAndFinalize(
        client,
        client.tx.balances.forceSetBalance(txSigner.address, 5_000_000n),
      );
      if (reducedFree.extrinsicError) throw reducedFree.extrinsicError;
      const transfer = new BalanceTransfer(walletKeys, tracker);
      const send = {
        client,
        moveFrom: MoveFrom.DefaultArgon as const,
        moveTo: MoveTo.External as const,
        externalAddress: otherWallet.walletKeys.defaultArgonAddress,
        assetsToMove: { [MoveToken.ARGN]: 10_000_000n },
        withdrawableMicrogons: afterCommit.held.Argon.eligible,
      };
      const preparedSend = await transfer.prepare(send);
      expect(preparedSend.canAfford).toBe(true);
      const sent = await transfer.submit(send, preparedSend);
      await sent.waitForPostProcessing;
      const afterSend = await readAccountCommitment(await getFinalizedClient(client), txSigner.address);
      expect(afterSend.status).toBe('ready');
      if (afterSend.status !== 'ready') throw new Error('Withdrawal send was not published');
      expect(afterSend.held.Argon).toEqual({ total: 16_000_000n, eligible: 10_000_000n });
      expect((await client.query.system.account(otherWallet.walletKeys.defaultArgonAddress)).data.free).toBe(
        10_000_000n,
      );
      const records = await db.transactionsTable.fetchAll();
      expect(records.map(record => [record.extrinsicType, record.status])).toEqual([
        [ExtrinsicType.Transfer, TransactionStatus.Finalized],
        [ExtrinsicType.AccountCommitmentCommitWithdrawable, TransactionStatus.Finalized],
        [ExtrinsicType.AccountCommitmentRequestWithdrawable, TransactionStatus.Finalized],
        [ExtrinsicType.AccountCommitmentSet, TransactionStatus.Finalized],
        [ExtrinsicType.AccountCommitmentSet, TransactionStatus.Finalized],
      ]);
    },
  );

  it.skipIf(expectedRuntimeSpec !== 164)(
    'queues mining and vault consent and funding before their prerequisite roles exist',
    async () => {
      for (const flow of ['mining', 'vault'] as const) {
        const { walletKeys } = createTestWallet(
          integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, `queued-${flow}`),
        );
        const account = await walletKeys.getDefaultArgonSigner();
        const mining = await walletKeys.getMiningBotSigner();
        const feeWallet = await walletKeys.getVaultDelegateSigner();
        let submitter = account;
        let delegate = feeWallet;
        if (flow === 'mining') {
          submitter = mining;
          delegate = await walletKeys.getMiningBidProxySigner();
        }

        const initialization = [
          client.tx.balances.forceSetBalance(account.address, 100_000_000n),
          client.tx.balances.forceSetBalance(mining.address, 20_000_000n),
        ];
        if (!(await client.query.accountCommitments.activated())) {
          initialization.push(client.tx.accountCommitments.activate());
        }
        const historyStart = await client.query.accountCommitments.investmentHistoryBackfilledToBlock();
        if (historyStart) {
          initialization.push(client.tx.accountCommitments.importInvestment(historyStart, [], true));
        }
        const initialized = await sudoSubmitAndFinalize(client, client.tx.utility.batchAll(initialization));
        if (initialized.extrinsicError) throw initialized.extrinsicError;
        await certifyDevAccount({ client, walletKeys });

        const terms = { noticeFrames: 365, exitCirculation: 1_000_000_000_000n * 1_000_000n };
        const enrolled = await submitAndFinalize(
          client,
          buildSetAccountCommitment({ client, terms, withdrawableArgons: 0n, withdrawableArgonots: 0n }),
          account,
        );
        if (enrolled.extrinsicError) throw enrolled.extrinsicError;

        let registration: SubmittableExtrinsic;
        if (flow === 'mining') {
          registration = client.tx.proxy.addProxy(delegate.address, 'MiningBidRealPaysFee', 0);
        } else {
          const xpub = await walletKeys.getBitcoinPublicKey(DEFAULT_MASTER_XPUB_PATH, BitcoinNetwork.Regtest);
          registration = Vault.buildCreateTx(client, {
            delegateAccountId: delegate.address,
            securitization: 10_000_000n,
            bitcoinXpubkey: bs58check.decode(xpub.publicExtendedKey),
            terms: Vault.encodeTerms(client.registry, {
              bitcoinAnnualPercentRate: new BigNumber(0.025),
              bitcoinBaseFee: 1_000_000n,
            }),
          });
        }
        const header = await client.rpc.chain.getHeader();
        const consent = await buildFeeWalletLink({
          client,
          account,
          submitter: submitter.address,
          feeWallets: [delegate],
          expiresAt: header.number.toNumber() + 64,
        });
        const nonce = (await client.query.system.account(submitter.address)).nonce;

        // Queue the dependents first: the pool must accept them while the role is still absent.
        const fundingStates: string[] = [];
        const linkingStates: string[] = [];
        const funding = await new TxSubmitter(
          client,
          client.tx.balances.transferKeepAlive(delegate.address, 1_000_000n),
          submitter,
        ).submit({ nonce: nonce + 2, era: 0, txStatusCallback: status => fundingStates.push(status.type) });
        const linking = await new TxSubmitter(client, consent, submitter).submit({
          nonce: nonce + 1,
          era: 0,
          txStatusCallback: status => linkingStates.push(status.type),
        });
        await waitFor(10_000, 'dependent calls to enter the future pool', async () => {
          return fundingStates.includes('Future') && linkingStates.includes('Future');
        });
        expect(await client.query.accountSecurity.managedWalletOwnerByAccount(delegate.address)).toBeNull();
        if (flow === 'mining') {
          expect((await client.query.proxy.proxies(mining.address))[0]).toEqual([]);
        } else {
          expect(await client.query.vaults.vaultIdByOperator(account.address)).toBeNull();
        }
        const registered = await new TxSubmitter(client, registration, submitter).submit({ nonce, era: 0 });
        await Promise.all([registered, linking, funding].map(result => result.waitForFinalizedBlock));
        console.info('Queued fee-wallet setup inclusion', {
          flow,
          blocks: [registered.blockNumber, linking.blockNumber, funding.blockNumber],
        });

        const finalized = await getFinalizedClient(client);
        expect((await finalized.query.system.account(delegate.address)).data.free).toBe(1_000_000n);
        expect((await finalized.query.system.account(submitter.address)).nonce).toBe(nonce + 3);
        expect(await resolveAccountCommitmentDefaultAccount(finalized, delegate.address)).toBe(account.address);
        expect(await finalized.query.accountSecurity.nextNonce(account.address)).toBe(1n);
        const snapshot = await readAccountCommitment(finalized, account.address);
        expect(snapshot.status).toBe('ready');
        if (snapshot.status !== 'ready') throw new Error('Commitment was not published');
        expect(snapshot.currentTerms).toEqual(terms);
      }
    },
  );

  it.skipIf(expectedRuntimeSpec !== 164).for([false, true])(
    'queues mining setup and reuses existing registration (%s)',
    async alreadyRegistered => {
      const { walletKeys } = createTestWallet(
        integrationAccountUri(
          inject('argonIntegrationRunId'),
          import.meta.filename,
          `grouped-fee-wallet-${alreadyRegistered}`,
        ),
      );
      const database = await createTestDb();
      let watch = new BlockWatch(clients);
      let transactionTracker = new TransactionTracker(Promise.resolve(database), watch);

      try {
        const defaultSigner = await walletKeys.getDefaultArgonSigner();
        const miningSigner = await walletKeys.getMiningBotSigner();
        const proxy = await walletKeys.getMiningBidProxySigner();
        const initialization = [
          client.tx.balances.forceSetBalance(defaultSigner.address, 100_000_000n),
          client.tx.balances.forceSetBalance(miningSigner.address, 20_000_000n),
        ];
        if (!(await client.query.accountCommitments.activated())) {
          initialization.push(client.tx.accountCommitments.activate());
        }

        const historyStart = await client.query.accountCommitments.investmentHistoryBackfilledToBlock();
        if (historyStart) {
          initialization.push(client.tx.accountCommitments.importInvestment(historyStart, [], true));
        }
        const initialized = await sudoSubmitAndFinalize(client, client.tx.utility.batchAll(initialization));
        if (initialized.extrinsicError) throw initialized.extrinsicError;

        await certifyDevAccount({ client, walletKeys });

        if (alreadyRegistered) {
          const assigned = await submitAndFinalize(
            client,
            client.tx.proxy.addProxy(proxy.address, 'MiningBidRealPaysFee', 0),
            miningSigner,
          );
          if (assigned.extrinsicError) throw assigned.extrinsicError;
          await sudoSubmitAndFinalize(client, client.tx.balances.forceSetBalance(proxy.address, 1_000_000n));
        }

        const wallets = new WalletsForArgon({
          walletKeys,
          dbPromise: Promise.resolve(database),
          blockWatch: watch,
          currency: new Currency(clients),
        });
        const commitment = new SetAccountCommitment(walletKeys, transactionTracker, wallets);
        const terms = { noticeFrames: 365, exitCirculation: 1_000_000_000_000n * 1_000_000n };
        const enrolled = await commitment.submit({
          client,
          txSigner: defaultSigner,
          terms,
          withdrawableArgons: 0n,
          withdrawableArgonots: 0n,
        });
        await enrolled.waitForPostProcessing;

        let linking = new LinkFeeWallets(walletKeys, transactionTracker);
        let setup = new MiningSetup(
          walletKeys,
          transactionTracker,
          new MiningBidProxySetup(walletKeys, transactionTracker),
          new Config(Promise.resolve(database)),
          linking,
        );
        const queued = await setup.ensureProxyReady(client);
        expect(queued.kind).toBe('transaction');
        if (queued.kind !== 'transaction') throw new Error('Expected queued setup');
        const attempts = (await database.transactionsTable.fetchAll()).filter(
          record => record.id >= queued.txInfo.tx.id,
        );
        expect(attempts.map(record => record.extrinsicType).sort()).toEqual(
          (alreadyRegistered
            ? [ExtrinsicType.AccountSecurityLinkFeeWallets]
            : [
                ExtrinsicType.MiningBidProxySetup,
                ExtrinsicType.AccountSecurityLinkFeeWallets,
                ExtrinsicType.MiningBidProxySetup,
              ]
          ).sort(),
        );
        void queued.waitForCompletion.catch(() => undefined);
        await transactionTracker.shutdown();
        watch.destroy();

        watch = new BlockWatch(clients);
        transactionTracker = new TransactionTracker(Promise.resolve(database), watch);
        linking = new LinkFeeWallets(walletKeys, transactionTracker);
        setup = new MiningSetup(
          walletKeys,
          transactionTracker,
          new MiningBidProxySetup(walletKeys, transactionTracker),
          new Config(Promise.resolve(database)),
          linking,
        );
        const restored = await setup.ensureProxyReady(client);
        expect(restored.kind).toBe('transaction');
        if (restored.kind !== 'transaction') throw new Error('Expected restored setup');
        expect(restored.txInfo.tx.id).toBe(queued.txInfo.tx.id);
        await restored.waitForCompletion;

        const finalized = await getFinalizedClient(client);
        expect((await finalized.query.system.account(proxy.address)).data.free).toBe(1_000_000n);
        const owner = await finalized.query.accountSecurity.managedWalletOwnerByAccount(proxy.address);
        expect(owner).toBe(miningSigner.address);
        expect(owner).not.toBe(defaultSigner.address);
        expect(await resolveAccountCommitmentDefaultAccount(finalized, proxy.address)).toBe(defaultSigner.address);
        const nonce = await finalized.query.accountSecurity.nextNonce(defaultSigner.address);
        const records = await database.transactionsTable.fetchAll();
        expect(await linking.ensure({ client, requireHistory: true })).toBeUndefined();
        expect(await setup.ensureProxyReady(client)).toEqual({ kind: 'ready' });
        expect((await database.transactionsTable.fetchAll()).map(record => record.id)).toEqual(
          records.map(record => record.id),
        );
        expect(records.every(record => record.followOnTxId !== record.id)).toBe(true);
        expect(await client.query.accountSecurity.nextNonce(defaultSigner.address)).toBe(nonce);

        await sudoSubmitAndFinalize(client, client.tx.balances.forceSetBalance(proxy.address, 10_000n));
        const biddingAccounts = new Accountset({
          client,
          txSubmitter: proxy,
          fundingAccountId: miningSigner.address,
          isProxy: true,
          subaccountRange: [],
        });
        expect(await biddingAccounts.planMiningBidProxySetup()).toEqual({ kind: 'ready' });
        const topUp = await setup.ensureProxyReady(client);
        expect(topUp.kind).toBe('transaction');
        if (topUp.kind !== 'transaction') throw new Error('Expected fee float top-up');
        expect(topUp.txInfo.tx.extrinsicType).toBe(ExtrinsicType.MiningBidProxySetup);
        expect((topUp.txInfo.tx.metadataJson as { phase: string }).phase).toBe('fund');
        await topUp.waitForCompletion;
        expect(await client.query.accountSecurity.nextNonce(defaultSigner.address)).toBe(nonce);
        await expect(
          (await getFinalizedClient(client)).query.system.account(proxy.address).then(account => account.data.free),
        ).resolves.toBe(1_000_000n);

        const snapshot = await readAccountCommitment(await getFinalizedClient(client), defaultSigner.address);
        expect(snapshot.status).toBe('ready');
        if (snapshot.status !== 'ready') throw new Error('Commitment was not published');
        expect(snapshot.currentTerms).toEqual(terms);
      } finally {
        await transactionTracker.shutdown();
        watch.destroy();
        await database.close();
      }
    },
  );

  it.skipIf(expectedRuntimeSpec !== 164).for([false, true])(
    'queues vault delegate setup and reuses an existing vault (%s)',
    async existingVault => {
      const { walletKeys } = createTestWallet(
        integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, `queued-vault-${existingVault}`),
      );
      const harness = await createBitcoinLocksClientHarness({
        archiveUrl: network.archiveUrl,
        esploraHost: network.networkConfigOverride.esploraHost,
        network: 'dev-docker',
        walletKeys,
      });
      const { db: database, miningFrames, bitcoinLocks, currency } = harness;
      let transactionTracker = harness.transactionTracker;
      const vaults = new Vaults('dev-docker', currency, miningFrames);
      Object.assign(vaults, {
        load: async () => undefined,
        updateRevenue: async () => ({}) as IAllVaultStats,
        saveStats: async () => undefined,
        loadStatsFromFile: async () => undefined,
      });
      const globalCouncil = new GlobalCouncil(
        Promise.resolve(database),
        walletKeys,
        miningFrames,
        async () => undefined,
      );
      const authorities = new MintingAuthorities(
        Promise.resolve(database),
        walletKeys,
        miningFrames,
        transactionTracker,
        async () => undefined,
      );
      let linking = new LinkFeeWallets(walletKeys, transactionTracker);
      let vault = new MyVault(
        Promise.resolve(database),
        vaults,
        walletKeys,
        transactionTracker,
        bitcoinLocks,
        miningFrames,
        globalCouncil,
        authorities,
        () => {
          throw new Error('No flexible-asset changes in this scenario');
        },
        linking,
      );
      try {
        const chain = await harness.clients.get(false);
        const account = await walletKeys.getDefaultArgonSigner();
        const delegate = await walletKeys.getVaultDelegateSigner();
        const initialization = [chain.tx.balances.forceSetBalance(account.address, 100_000_000n)];
        if (!(await chain.query.accountCommitments.activated()))
          initialization.push(chain.tx.accountCommitments.activate());
        const historyStart = await chain.query.accountCommitments.investmentHistoryBackfilledToBlock();
        if (historyStart) initialization.push(chain.tx.accountCommitments.importInvestment(historyStart, [], true));
        await sudoSubmitAndFinalize(chain, chain.tx.utility.batchAll(initialization));
        await certifyDevAccount({ client: chain, walletKeys });
        await vault.load();

        if (existingVault) {
          const xpub = await walletKeys.getBitcoinPublicKey(DEFAULT_MASTER_XPUB_PATH, BitcoinNetwork.Regtest);
          const created = await submitAndFinalize(
            chain,
            Vault.buildCreateTx(chain, {
              delegateAccountId: delegate.address,
              securitization: defaultVaultSetup.securitizationMicrogons,
              bitcoinXpubkey: bs58check.decode(xpub.publicExtendedKey),
              terms: Vault.encodeTerms(chain.registry, {
                bitcoinAnnualPercentRate: new BigNumber(0.025),
                bitcoinBaseFee: 1_000_000n,
              }),
            }),
            account,
          );
          if (created.extrinsicError) throw created.extrinsicError;
          const councilRegistration = await globalCouncil.buildRegisterCouncilSignerTx(chain);
          if (councilRegistration) {
            const registered = await submitAndFinalize(chain, councilRegistration, account);
            if (registered.extrinsicError) throw registered.extrinsicError;
          }
          const finalized = await getFinalizedClient(chain);
          const vaultId = await finalized.query.vaults.vaultIdByOperator(account.address);
          await vault.recordVault({
            vault: await Vault.get(finalized, vaultId!),
            createBlockNumber: created.blockNumber!,
            txFee: created.finalFee ?? 0n,
            masterXpubPath: DEFAULT_MASTER_XPUB_PATH,
          });
          await sudoSubmitAndFinalize(
            chain,
            chain.tx.balances.forceSetBalance(delegate.address, targetVaultDelegateBalance),
          );
        }

        const terms = { noticeFrames: 365, exitCirculation: 1_000_000_000_000n * 1_000_000n };
        const wallets = new WalletsForArgon({
          walletKeys,
          dbPromise: Promise.resolve(database),
          blockWatch: miningFrames.blockWatch,
          currency,
        });
        const enrolled = await new SetAccountCommitment(walletKeys, transactionTracker, wallets).submit({
          client: chain,
          txSigner: account,
          terms,
          withdrawableArgons: 0n,
          withdrawableArgonots: 0n,
        });
        await enrolled.waitForPostProcessing;
        let queued;
        if (existingVault) {
          queued = await vault.ensureVaultDelegateReady();
        } else {
          const interrupted = vi
            .spyOn(TransactionsTable.prototype, 'recordFollowOnTxId')
            .mockRejectedValueOnce(new Error('Synthetic queue write failure'));
          try {
            await expect(
              vault.createNew({ vaultSetup: defaultVaultSetup, masterXpubPath: DEFAULT_MASTER_XPUB_PATH }),
            ).rejects.toThrow('Synthetic queue write failure');
          } finally {
            interrupted.mockRestore();
          }
          const root = transactionTracker.data.txInfos.find(
            info => info.tx.extrinsicType === ExtrinsicType.VaultCreate,
          )!;
          expect(root.tx.followOnTxId).toBeUndefined();
          expect(root.tx.isFinalized || root.txResult.isFinalized).toBe(false);
          expect((await database.transactionsTable.fetchAll()).filter(record => record.id >= root.tx.id)).toHaveLength(
            1,
          );
          vault.unsubscribe();
          await transactionTracker.shutdown();

          transactionTracker = new TransactionTracker(Promise.resolve(database), miningFrames.blockWatch);
          linking = new LinkFeeWallets(walletKeys, transactionTracker);
          vault = new MyVault(
            Promise.resolve(database),
            vaults,
            walletKeys,
            transactionTracker,
            bitcoinLocks,
            miningFrames,
            globalCouncil,
            authorities,
            () => {
              throw new Error('No flexible-asset changes in this scenario');
            },
            linking,
          );
          await vault.load();
          const [first, second] = await Promise.all([
            vault.createNew({ vaultSetup: defaultVaultSetup, masterXpubPath: DEFAULT_MASTER_XPUB_PATH }),
            vault.createNew({ vaultSetup: defaultVaultSetup, masterXpubPath: DEFAULT_MASTER_XPUB_PATH }),
          ]);
          queued = first;
          expect(first.tx.id).toBe(root.tx.id);
          expect(second.tx.id).toBe(root.tx.id);
        }
        const root = queued;
        if (!root) throw new Error('Expected vault setup to be queued');
        await root.waitForCompletion;
        expect(vault.createdVault?.delegateAccountId).toBe(delegate.address);
        const finalized = await getFinalizedClient(chain);
        expect((await finalized.query.system.account(delegate.address)).data.free).toBe(targetVaultDelegateBalance);
        expect(await resolveAccountCommitmentDefaultAccount(finalized, delegate.address)).toBe(account.address);
        const records = await database.transactionsTable.fetchAll();
        const setupRecords = records.filter(record => record.id >= root.tx.id);
        expect(setupRecords.map(record => record.extrinsicType).sort()).toEqual(
          (existingVault
            ? [ExtrinsicType.AccountSecurityLinkFeeWallets]
            : [
                ExtrinsicType.VaultCreate,
                ExtrinsicType.AccountSecurityLinkFeeWallets,
                ExtrinsicType.VaultTopUpBitcoinLockDelegate,
              ]
          ).sort(),
        );
        if (!existingVault) {
          const link = setupRecords.find(
            record => record.extrinsicType === ExtrinsicType.AccountSecurityLinkFeeWallets,
          )!;
          const funding = setupRecords.find(
            record => record.extrinsicType === ExtrinsicType.VaultTopUpBitcoinLockDelegate,
          )!;
          expect(setupRecords.find(record => record.id === root.tx.id)?.followOnTxId).toBe(link.id);
          expect(link.followOnTxId).toBe(funding.id);
        }
        expect(await vault.ensureVaultDelegateReady()).toBeUndefined();
        expect((await database.transactionsTable.fetchAll()).map(record => record.id)).toEqual(
          records.map(record => record.id),
        );

        const authNonce = await finalized.query.accountSecurity.nextNonce(account.address);
        await sudoSubmitAndFinalize(chain, chain.tx.balances.forceSetBalance(delegate.address, 10_000n));
        const topUp = await vault.ensureVaultDelegateReady();
        expect(topUp?.tx.extrinsicType).toBe(ExtrinsicType.VaultTopUpBitcoinLockDelegate);
        await topUp!.waitForCompletion;
        const afterTopUp = await getFinalizedClient(chain);
        expect((await afterTopUp.query.system.account(delegate.address)).data.free).toBe(targetVaultDelegateBalance);
        expect(await afterTopUp.query.accountSecurity.nextNonce(account.address)).toBe(authNonce);
        const snapshot = await readAccountCommitment(afterTopUp, account.address);
        expect(snapshot.status).toBe('ready');
        if (snapshot.status === 'ready') expect(snapshot.currentTerms).toEqual(terms);
      } finally {
        vault.unsubscribe();
        await transactionTracker.shutdown();
        await cleanupBitcoinLocksClientHarness(harness);
        setMainchainClients(clients);
      }
    },
  );

  it.skipIf(expectedRuntimeSpec !== 164).each(['collect', 'menu'] as const)(
    'orders fee-wallet consent and %s enrollment, retaining earnings when commitment fails',
    async entry => {
      const { walletKeys } = createTestWallet(
        integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, `fee-wallet-${entry}`),
      );
      const harness = await createBitcoinLocksClientHarness({
        archiveUrl: network.archiveUrl,
        esploraHost: network.networkConfigOverride.esploraHost,
        network: 'dev-docker',
        walletKeys,
      });
      const vaults = new Vaults('dev-docker', harness.currency, harness.miningFrames);
      Object.assign(vaults, {
        load: async () => undefined,
        updateRevenue: async () => ({}) as IAllVaultStats,
        saveStats: async () => undefined,
        loadStatsFromFile: async () => undefined,
      });
      const council = new GlobalCouncil(
        Promise.resolve(harness.db),
        walletKeys,
        harness.miningFrames,
        async () => undefined,
      );
      const authorities = new MintingAuthorities(
        Promise.resolve(harness.db),
        walletKeys,
        harness.miningFrames,
        harness.transactionTracker,
        async () => undefined,
      );
      const myVault = new MyVault(
        Promise.resolve(harness.db),
        vaults,
        walletKeys,
        harness.transactionTracker,
        harness.bitcoinLocks,
        harness.miningFrames,
        council,
        authorities,
        () => {
          throw new Error('No flexible-asset changes in this scenario');
        },
        new LinkFeeWallets(walletKeys, harness.transactionTracker),
      );
      let restoredTracker: TransactionTracker | undefined;
      try {
        const chain = await harness.clients.get(false);
        if (!(await chain.query.accountCommitments.activated())) {
          const activation = await sudoSubmitAndFinalize(chain, chain.tx.accountCommitments.activate());
          if (activation.extrinsicError) throw activation.extrinsicError;
        }
        const historyStart = await chain.query.accountCommitments.investmentHistoryBackfilledToBlock();
        if (historyStart) {
          const imported = await sudoSubmitAndFinalize(
            chain,
            chain.tx.accountCommitments.importInvestment(historyStart, [], true),
          );
          if (imported.extrinsicError) throw imported.extrinsicError;
        }
        const txSigner = await walletKeys.getDefaultArgonSigner();
        const miningSigner = await walletKeys.getMiningBotSigner();
        const proxy = await walletKeys.getMiningBidProxySigner();
        const delegate = await walletKeys.getVaultDelegateSigner();
        const funded = await sudoSubmitAndFinalize(
          chain,
          chain.tx.balances.forceSetBalance(txSigner.address, 100_000_000n),
        );
        if (funded.extrinsicError) throw funded.extrinsicError;
        await certifyDevAccount({ client: chain, walletKeys });

        // An imported vault predates the app's automatic fee-wallet linking.
        const xpub = await walletKeys.getBitcoinPublicKey(DEFAULT_MASTER_XPUB_PATH, BitcoinNetwork.Regtest);
        const created = await submitAndFinalize(
          chain,
          Vault.buildCreateTx(chain, {
            delegateAccountId: delegate.address,
            securitization: defaultVaultSetup.securitizationMicrogons,
            bitcoinXpubkey: bs58check.decode(xpub.publicExtendedKey),
            terms: Vault.encodeTerms(chain.registry, {
              bitcoinAnnualPercentRate: new BigNumber(0.025),
              bitcoinBaseFee: 1_000_000n,
            }),
          }),
          txSigner,
        );
        if (created.extrinsicError) throw created.extrinsicError;
        const importedVaultClient = await getFinalizedClient(chain);
        const vaultId = await importedVaultClient.query.vaults.vaultIdByOperator(txSigner.address);
        await myVault.load();
        await myVault.recordVault({
          vault: await Vault.get(importedVaultClient, vaultId!),
          createBlockNumber: created.blockNumber!,
          txFee: created.finalFee ?? 0n,
          masterXpubPath: DEFAULT_MASTER_XPUB_PATH,
        });

        const funding = await submitAndFinalize(
          chain,
          chain.tx.utility.batchAll([
            chain.tx.balances.transferKeepAlive(miningSigner.address, 20_000_000n),
            chain.tx.balances.transferKeepAlive(delegate.address, 1_000_000n),
          ]),
          txSigner,
        );
        if (funding.extrinsicError) throw funding.extrinsicError;
        const proxySetup = await submitAndFinalize(
          chain,
          chain.tx.proxy.addProxy(proxy.address, 'MiningBidRealPaysFee', 0),
          miningSigner,
        );
        if (proxySetup.extrinsicError) throw proxySetup.extrinsicError;

        const wallets = new WalletsForArgon({
          walletKeys,
          dbPromise: Promise.resolve(harness.db),
          blockWatch: harness.miningFrames.blockWatch,
          currency: harness.currency,
        });
        const operation = new SetAccountCommitment(walletKeys, harness.transactionTracker, wallets);
        const link = new LinkFeeWallets(walletKeys, harness.transactionTracker);
        const combined = new AccountCommitmentCollect(myVault, wallets, operation, harness.transactionTracker);
        const collect = new EarningsCollect(
          myVault,
          harness.transactionTracker,
          wallets,
          () => undefined,
          combined,
          link,
        );
        const before = await readAccountCommitment(await getFinalizedClient(chain), txSigner.address);
        const feeBefore = await readAccountCommitment(await getFinalizedClient(chain), delegate.address);
        expect(before.status).toBe('ready');
        expect(feeBefore.status).toBe('ready');
        if (before.status !== 'ready' || feeBefore.status !== 'ready') throw new Error('Fee history was not ready');
        expect(await chain.query.accountSecurity.managedWalletOwnerByAccount(delegate.address)).toBeNull();
        expect(await chain.query.accountSecurity.managedWalletOwnerByAccount(proxy.address)).toBeNull();

        const positionKey = chain.query.treasuryPositions.positionsByAccount.key(txSigner.address);
        const position = chain.registry.createType('PalletTreasuryPositionsPosition', {
          collectAccrued: { bondEarnings: 10_000_000n },
        });
        const custody = chain.registry
          .createType(
            'AccountId32',
            Uint8Array.from([
              ...new TextEncoder().encode('modl'),
              ...chain.raw.consts.treasuryPositions.palletId.toU8a(),
              ...new Uint8Array(20),
            ]),
          )
          .toString();
        const seeded = await sudoSubmitAndFinalize(
          chain,
          chain.tx.utility.batchAll([
            chain.tx.system.setStorage([
              [positionKey, position.toHex()],
              // This network postpones frame turns; define the opening circulation for an active program frame.
              [
                chain.registry
                  .createType('StorageKey', chain.query.accountCommitments.circulationAtFrameStart.key()!)
                  .toHex(),
                u8aToHex(chain.registry.createType('u128', 20_000_000n * 1_000_000n).toU8a()),
              ],
            ]),
            chain.tx.balances.forceSetBalance(custody, 100_000_000n),
          ]),
        );
        if (seeded.extrinsicError) throw seeded.extrinsicError;
        const finalized = await getFinalizedClient(chain);
        const finalizedHeader = await chain.rpc.chain.getHeader(await chain.rpc.chain.getFinalizedHead());
        const header = await harness.miningFrames.blockWatch.getHeader(finalizedHeader.number.toNumber());
        const accountSnapshot = await wallets.readAccountSnapshot({ api: finalized, header });
        const input = {
          client: chain,
          txSigner,
          terms: { noticeFrames: 365, exitCirculation: 1_000_000_000_000n * 1_000_000n },
          withdrawableArgons: 0n,
          withdrawableArgonots: 0n,
        };

        const recordsBeforeBudgetCheck = await harness.db.transactionsTable.fetchAll();
        for (const withdrawableArgons of [0n, 100_000n]) {
          const budgetInput = { ...input, withdrawableArgons };
          let followOn = await operation.prepare(budgetInput);
          if (entry === 'collect') {
            followOn = await combined.prepare({
              ...budgetInput,
              accounts: [txSigner.address],
            });
          }
          const linking = await link.prepare({
            client: chain,
            account: txSigner,
            txSigner,
            feeWallets: [delegate, proxy],
          });
          const existentialDeposit = chain.consts.balances.existentialDeposit;
          const insufficientBalance =
            linking.txFeePlusTip + followOn.txFeePlusTip + withdrawableArgons + existentialDeposit - 1n;
          expect(insufficientBalance).toBeGreaterThan(linking.txFeePlusTip + existentialDeposit);
          expect(insufficientBalance).toBeGreaterThan(followOn.txFeePlusTip + withdrawableArgons + existentialDeposit);
          const reduced = await sudoSubmitAndFinalize(
            chain,
            chain.tx.balances.forceSetBalance(txSigner.address, insufficientBalance),
          );
          if (reduced.extrinsicError) throw reduced.extrinsicError;

          let submission: Promise<TransactionInfo>;
          if (entry === 'collect') {
            submission = collect.collectWithCommitment(budgetInput, () => accountSnapshot.accounts);
          } else {
            submission = wallets.setCommitment(budgetInput, {
              linkFeeWallets: link,
              setAccountCommitment: operation,
            });
          }
          const [outcome] = await Promise.allSettled([submission]);
          expect(await harness.db.transactionsTable.fetchAll()).toEqual(recordsBeforeBudgetCheck);

          const afterBudgetCheck = await getFinalizedClient(chain);
          expect((await afterBudgetCheck.query.system.account(txSigner.address)).data.free).toBe(insufficientBalance);
          expect(await afterBudgetCheck.query.accountSecurity.managedWalletOwnerByAccount(delegate.address)).toBeNull();
          expect(await afterBudgetCheck.query.accountSecurity.managedWalletOwnerByAccount(proxy.address)).toBeNull();
          expect(await readAccountCommitment(afterBudgetCheck, txSigner.address)).toEqual(
            expect.objectContaining({ status: 'ready', hasEnrolled: false }),
          );
          expect(
            (await afterBudgetCheck.query.treasuryPositions.positionsByAccount(txSigner.address))?.collectAccrued
              .bondEarnings,
          ).toBe(10_000_000n);
          expect(await wallets.readCollectionHistory()).toEqual([]);
          expect(outcome).toMatchObject({ status: 'rejected', reason: expect.any(Error) });
          expect((outcome as PromiseRejectedResult).reason.message).toContain('Internal App Wallet');
        }

        const toppedUp = await sudoSubmitAndFinalize(
          chain,
          chain.tx.balances.forceSetBalance(txSigner.address, 100_000_000n),
        );
        if (toppedUp.extrinsicError) throw toppedUp.extrinsicError;

        // There is no ARGNOT to reserve. The chain must reject enrollment without paying any earnings.
        const invalid = { ...input, withdrawableArgonots: 1_000_000n };
        let failed: TransactionInfo;
        if (entry === 'menu') {
          const menuSubmission = wallets.setCommitment(invalid, {
            linkFeeWallets: link,
            setAccountCommitment: operation,
          });
          const dependentCollect = collect.collect(accountSnapshot.accounts);
          const completion = Promise.allSettled([menuSubmission, dependentCollect]);
          await vi.waitFor(() => {
            expect(
              harness.transactionTracker.findLatestTxInfo(
                info => info.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet,
              ),
            ).toBeDefined();
          }, 20_000);
          const linking = harness.transactionTracker.findLatestTxInfo(
            info => info.tx.extrinsicType === ExtrinsicType.AccountSecurityLinkFeeWallets,
          )!;
          expect(linking.tx.isFinalized).toBe(false);
          const results = await completion;
          expect(results[1].status).toBe('rejected');
          failed = harness.transactionTracker.findLatestTxInfo(
            info => info.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet,
          )!;
          await expect(failed.waitForPostProcessing).rejects.toThrow();
        } else {
          failed = await collect.collectWithCommitment(invalid, () => accountSnapshot.accounts);
          const linking = harness.transactionTracker.findLatestTxInfo(
            info => info.tx.extrinsicType === ExtrinsicType.AccountSecurityLinkFeeWallets,
          )!;
          expect(linking.tx.isFinalized).toBe(false);
          expect(linking.tx.followOnTxId).toBe(failed.tx.id);
          expect(failed.tx.txNonce).toBe(linking.tx.txNonce! + 1);
          await expect(failed.waitForPostProcessing).rejects.toThrow();
          await expect(collect.collect(accountSnapshot.accounts)).rejects.toThrow();
        }

        const afterFailure = await getFinalizedClient(chain);
        expect(
          (await afterFailure.query.treasuryPositions.positionsByAccount(txSigner.address))?.collectAccrued
            .bondEarnings,
        ).toBe(10_000_000n);
        expect(await wallets.readCollectionHistory()).toEqual([]);
        const notEnrolled = await readAccountCommitment(afterFailure, txSigner.address);
        expect(notEnrolled).toEqual(expect.objectContaining({ status: 'ready', hasEnrolled: false }));

        if (entry === 'menu') {
          // Restore the failed attempt without its in-memory command promise or postprocessor.
          restoredTracker = new TransactionTracker(Promise.resolve(harness.db), harness.miningFrames.blockWatch);
          const restoredWallets = new WalletsForArgon({
            walletKeys,
            dbPromise: Promise.resolve(harness.db),
            blockWatch: harness.miningFrames.blockWatch,
            currency: harness.currency,
          });
          const restoredCollect = new EarningsCollect(myVault, restoredTracker, restoredWallets);
          await expect(restoredCollect.collect(accountSnapshot.accounts)).rejects.toThrow();
          expect(
            (await harness.db.transactionsTable.fetchAll()).some(
              record => record.extrinsicType === ExtrinsicType.EarningsCollect,
            ),
          ).toBe(false);
        }

        let info: TransactionInfo;
        if (entry === 'menu') {
          const menuSubmission = wallets.setCommitment(input, {
            linkFeeWallets: link,
            setAccountCommitment: operation,
          });
          const dependentCollect = collect.collect(accountSnapshot.accounts);
          await menuSubmission;
          [info] = await dependentCollect;
          const committed = harness.transactionTracker.findLatestTxInfo(
            candidate => candidate.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet,
          )!;
          expect(committed.tx.isFinalized).toBe(false);
        } else {
          const submission = collect.collectWithCommitment(input, () => accountSnapshot.accounts);
          expect(collect.data.submission).toBeDefined();
          await expect(collect.collectWithCommitment(input, () => accountSnapshot.accounts)).rejects.toThrow(
            'already being submitted',
          );
          info = await submission;
        }
        await info.waitForPostProcessing;
        if (entry === 'menu') {
          const committed = harness.transactionTracker.findLatestTxInfo(
            candidate => candidate.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet,
          )!;
          expect(committed.tx.blockHeight!).toBeLessThanOrEqual(info.tx.blockHeight!);
        }
        expect(collect.data.submission).toBeUndefined();

        const after = await getFinalizedClient(chain);
        expect(await after.query.accountSecurity.managedWalletOwnerByAccount(delegate.address)).toBe(txSigner.address);
        // Consent links the proxy to its mining owner inside the registered account group.
        expect(await after.query.accountSecurity.managedWalletOwnerByAccount(proxy.address)).toBe(miningSigner.address);
        expect(await resolveAccountCommitmentDefaultAccount(after, proxy.address)).toBe(txSigner.address);
        expect(await after.query.accountSecurity.registrations(txSigner.address)).toBeNull();
        const enrolled = await readAccountCommitment(after, txSigner.address);
        expect(enrolled.status).toBe('ready');
        if (enrolled.status !== 'ready') throw new Error('Enrollment was not published');
        expect(enrolled.hasEnrolled).toBe(true);
        expect(enrolled.rewardShareParts).toBe(1_000_000);
        expect(enrolled.netExternalInvestmentInMicrogons).toBe(
          before.netExternalInvestmentInMicrogons + feeBefore.netExternalInvestmentInMicrogons,
        );
        const records = await harness.db.transactionsTable.fetchAll();
        const linked = records.find(record => record.extrinsicType === ExtrinsicType.AccountSecurityLinkFeeWallets)!;
        expect(linked.status).toBe(TransactionStatus.Finalized);
        expect(linked.id).toBeLessThan(info.tx.id);
        if (entry === 'collect') {
          expect(info.tx.extrinsicType).toBe(ExtrinsicType.AccountCommitmentCollect);
          expect(info.txResult.events).toContainEqual(
            expect.objectContaining({ section: 'accountCommitments', method: 'CommitmentChanged' }),
          );
        }
        const receipts = await wallets.readCollectionHistory();
        expect(receipts).toContainEqual(
          expect.objectContaining({
            account: txSigner.address,
            amounts: expect.objectContaining({ bondEarnings: 10_000_000n }),
          }),
        );
      } finally {
        await restoredTracker?.shutdown();
        myVault.unsubscribe();
        await cleanupBitcoinLocksClientHarness(harness);
        setMainchainClients(clients);
      }
    },
  );
});
