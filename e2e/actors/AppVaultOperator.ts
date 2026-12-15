import { EarningsCollect } from '../../src-vue/lib/EarningsCollect.ts';
import { WalletsForArgon } from '../../src-vue/lib/WalletsForArgon.ts';
import { submitAndFinalize } from '@argonprotocol/apps-core/__test__/helpers/mainchain.ts';
import { runtimeClient, type LiveRuntimeQueries } from '@argonprotocol/runtime-client';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createOperationalAccessProof,
  bigIntMax,
  Currency,
  getCertificationPositionsQuery,
  hasCompletedTreasuryCertificationRequirements,
  JsonExt,
  loadCertificationProgress,
  MainchainClients,
  MiningFrames,
  MoveTo,
  NetworkConfig,
  TreasuryBonds,
  BitcoinLock,
  BitcoinFission,
  TxSubmitter,
  type ArgonApi,
  type ArgonClient,
  type INetworkConfigOverride,
  TxSigner,
} from '@argonprotocol/apps-core';
import {
  createBitcoinAddress,
  generateBlocks,
  sendBitcoinToAddress,
} from '@argonprotocol/apps-core/__test__/helpers/bitcoinCli.ts';
import { waitFor } from '@argonprotocol/apps-core/__test__/helpers/waitFor.ts';
import { Keyring, MICROGONS_PER_ARGON } from '@argonprotocol/mainchain';
import type { SubmittableExtrinsic } from '@argonprotocol/mainchain';
import { sudoFundWallet } from '@argonprotocol/apps-core/__test__/helpers/sudoFundWallet.ts';
import { sudo } from '@argonprotocol/testing';
import type { IInviteResponse, IListInvitesResponse } from '@argonprotocol/apps-router';
import { DelegateSubmitLane } from '../../bot/src/DelegateSubmitLane.ts';
import { EthereumGatewayProverService } from '../../bot/src/EthereumGatewayProverService.ts';
import BitcoinLocks from '../../src-vue/lib/BitcoinLocks.ts';
import { BitcoinFissions } from '../../src-vue/lib/BitcoinFissions.ts';
import BitcoinMempool from '../../src-vue/lib/BitcoinMempool.ts';
import { Config } from '../../src-vue/lib/Config.ts';
import { ArgonBonds } from '../../src-vue/lib/ArgonBonds.ts';
import { loadEthereumChainConfig, type GatewayRelayOptions } from '../../src-vue/lib/EthereumClient.ts';
import { GlobalCouncil } from '../../src-vue/lib/GlobalCouncil.ts';
import { MintingAuthorities } from '../../src-vue/lib/MintingAuthorities.ts';
import { DEFAULT_MASTER_XPUB_PATH, MyVault } from '../../src-vue/lib/MyVault.ts';
import {
  activateOperationalAccountSetup,
  buildOperatorAccountRegistrationTx,
  getOperationalChainProgressFromAccount,
  getOperationalRewardConfig,
  loadOperationalAccountSetup,
  loadOperationalAccount,
} from '../../src-vue/lib/OperationalAccount.ts';
import { TransactionTracker } from '../../src-vue/lib/TransactionTracker.ts';
import { BitcoinLockCreate } from '../../src-vue/lib/txs/BitcoinLock.create.ts';
import { BitcoinLiquidCreate } from '../../src-vue/lib/txs/BitcoinLiquid.create.ts';
import { BitcoinLockResecuritize } from '../../src-vue/lib/txs/BitcoinLock.resecuritize.ts';
import { UpstreamOperatorClient } from '../../src-vue/lib/UpstreamOperatorClient.ts';
import { Vaults } from '../../src-vue/lib/Vaults.ts';
import { createTestDb } from '../../src-vue/__test__/helpers/db.ts';
import { getEthereumGatewayPauseReason, setMainchainClients } from '../../src-vue/stores/mainchain.ts';
import { Db } from '../../src-vue/lib/Db.ts';
import type { WalletKeys } from '../../src-vue/lib/WalletKeys.ts';
import { ServerAuthClient } from '../../src-vue/lib/ServerAuthClient.ts';
import type { ServerApiClient } from '../../src-vue/lib/ServerApiClient.ts';
import { LinkFeeWallets } from '../../src-vue/lib/txs/AccountSecurity.linkFeeWallets.ts';

type IEthereumMintingAuthorityWalletSetup = {
  councilSigner: string;
  delegateAddress: string;
  mintingAuthoritySigner: string;
  vaultingAddress: string;
};

export type IEthereumMintingAuthorityStatus = IEthereumMintingAuthorityWalletSetup & {
  authorityActive: boolean;
  authorityPendingActivation: boolean;
  gatewayPauseReason: string;
  hasActivationRepaymentPricing: boolean;
  hasActiveCouncil: boolean;
  hasEthereumChainConfig: boolean;
  pendingApprovals: number;
};

export class AppVaultOperator {
  public readonly walletKeys: WalletKeys;
  public readonly config: Config;
  public readonly myVault: MyVault;
  public readonly collect: EarningsCollect;
  public readonly globalCouncil: GlobalCouncil;
  public readonly mintingAuthorities: MintingAuthorities;
  public readonly transactionTracker: TransactionTracker;

  private constructor(args: {
    db: Db;
    walletKeys: WalletKeys;
    miningFrames: MiningFrames;
    config: Config;
    myVault: MyVault;
    collect: EarningsCollect;
    globalCouncil: GlobalCouncil;
    mintingAuthorities: MintingAuthorities;
    transactionTracker: TransactionTracker;
    bitcoinLocks: BitcoinLocks;
    bitcoinFissions: BitcoinFissions;
    bitcoinLockCreate: BitcoinLockCreate;
    bitcoinLiquidCreate: BitcoinLiquidCreate;
    gatewayProofDirectory: string;
    gatewayProverService: EthereumGatewayProverService;
  }) {
    this.#db = args.db;
    this.walletKeys = args.walletKeys;
    this.#miningFrames = args.miningFrames;
    this.config = args.config;
    this.myVault = args.myVault;
    this.collect = args.collect;
    this.globalCouncil = args.globalCouncil;
    this.mintingAuthorities = args.mintingAuthorities;
    this.transactionTracker = args.transactionTracker;
    this.#bitcoinLocks = args.bitcoinLocks;
    this.#bitcoinFissions = args.bitcoinFissions;
    this.#bitcoinLockCreate = args.bitcoinLockCreate;
    this.#bitcoinLiquidCreate = args.bitcoinLiquidCreate;
    this.#gatewayProofDirectory = args.gatewayProofDirectory;
    this.#gatewayProverService = args.gatewayProverService;
  }

  #db: Db;
  #miningFrames: MiningFrames;
  #bitcoinLocks: BitcoinLocks;
  #bitcoinFissions: BitcoinFissions;
  #bitcoinLockCreate: BitcoinLockCreate;
  #bitcoinLiquidCreate: BitcoinLiquidCreate;
  #gatewayProofDirectory: string;
  #gatewayProverService: EthereumGatewayProverService;

  public static async load(args: {
    clients: MainchainClients;
    walletKeys: WalletKeys;
    networkConfigOverride?: INetworkConfigOverride;
    serverApiClient?: ServerApiClient;
  }): Promise<AppVaultOperator> {
    const { clients, walletKeys, networkConfigOverride, serverApiClient } = args;

    NetworkConfig.setNetwork('dev-docker');
    setMainchainClients(clients);
    if (networkConfigOverride) {
      NetworkConfig.setRuntimeOverride('dev-docker', networkConfigOverride);
    }

    const db = await createTestDb();
    const dbPromise = Promise.resolve(db);
    const miningFrames = new MiningFrames(clients);
    const currency = new Currency(clients);
    const transactionTracker = new TransactionTracker(dbPromise, miningFrames.blockWatch);
    const upstreamOperatorClient = new UpstreamOperatorClient();
    const bitcoinLocks = new BitcoinLocks(
      dbPromise,
      walletKeys,
      miningFrames.blockWatch,
      currency,
      transactionTracker,
      new BitcoinMempool(NetworkConfig.get().esploraHost),
    );
    const bitcoinFissions = new BitcoinFissions(
      dbPromise,
      walletKeys.defaultArgonAddress,
      miningFrames.blockWatch,
      currency,
    );
    const globalCouncil = new GlobalCouncil(dbPromise, walletKeys, miningFrames, async () => undefined);
    const relaySubmitLane = new DelegateSubmitLane(
      new TxSigner(new Keyring({ type: 'sr25519' }).createFromUri('//Charlie')),
    );
    const gatewayProofDirectory = await mkdtemp(join(tmpdir(), 'e2e-gateway-prover-'));
    const ethereumGatewayProverService = new EthereumGatewayProverService(
      relaySubmitLane,
      miningFrames.blockWatch,
      gatewayProofDirectory,
      {
        shouldApplySharedRelayStagger: false,
      },
    );
    const mintingAuthorities = new MintingAuthorities(
      dbPromise,
      walletKeys,
      miningFrames,
      transactionTracker,
      async () => undefined,
      async () => ({
        serverApiClient: {
          getEthereumRelayStatus: async () => {
            relaySubmitLane.client = await clients.get(false);
            return await ethereumGatewayProverService.getRelayStatus();
          },
          requestEthereumGatewayCatchUp: async request => {
            relaySubmitLane.client = await clients.get(false);
            return await ethereumGatewayProverService.runToCheckpoint(request);
          },
        },
      }),
    );
    let vaultStats: string | null = null;
    const vaults = new Vaults('dev-docker', currency, miningFrames, {
      read: async () => vaultStats,
      write: async data => {
        vaultStats = data;
      },
    });
    let flexibleAssetBonds: ArgonBonds | undefined;
    const myVault = new MyVault(
      dbPromise,
      vaults,
      walletKeys,
      transactionTracker,
      bitcoinLocks,
      miningFrames,
      globalCouncil,
      mintingAuthorities,
      () => (flexibleAssetBonds ??= new ArgonBonds(dbPromise, config, currency, miningFrames, walletKeys)),
      new LinkFeeWallets(walletKeys, transactionTracker),
      () => serverApiClient,
    );
    const bitcoinLockResecuritize = new BitcoinLockResecuritize(
      bitcoinLocks,
      transactionTracker,
      currency,
      upstreamOperatorClient,
    );
    const bitcoinLiquidCreate = new BitcoinLiquidCreate(
      bitcoinFissions,
      transactionTracker,
      bitcoinLocks,
      vaults,
      bitcoinLockResecuritize,
      upstreamOperatorClient,
      miningFrames.blockWatch,
    );
    const bitcoinLockCreate = new BitcoinLockCreate(bitcoinLocks, transactionTracker, currency, upstreamOperatorClient);
    const config = new Config(dbPromise);

    Object.assign(vaults, {
      load: () => Promise.resolve(),
      updateRevenue: async () => ({}),
    });

    const actor = new AppVaultOperator({
      gatewayProofDirectory,
      gatewayProverService: ethereumGatewayProverService,
      db,
      walletKeys,
      miningFrames,
      config,
      myVault,
      collect: new EarningsCollect(
        myVault,
        transactionTracker,
        new WalletsForArgon({ walletKeys, dbPromise, blockWatch: miningFrames.blockWatch, currency }),
        () => serverApiClient,
      ),
      globalCouncil,
      mintingAuthorities,
      transactionTracker,
      bitcoinLocks,
      bitcoinFissions,
      bitcoinLockCreate,
      bitcoinLiquidCreate,
    });
    try {
      await currency.fetchMainchainRates();
      await config.load();

      const chainConfig = await loadEthereumChainConfig();
      if (chainConfig) {
        await walletKeys.configureEthereumSignerPolicy({
          chainId: chainConfig.chainId,
          gatewayAddress: chainConfig.gatewayAddress,
          tokenAddresses: [chainConfig.argonTokenAddress, chainConfig.argonotTokenAddress],
        });
      }

      await myVault.load();
      await actor.collect.load();
      await bitcoinLocks.load();
      await bitcoinFissions.load();
      await Promise.all([bitcoinLockCreate.load(), bitcoinLockResecuritize.load(), bitcoinLiquidCreate.load()]);
      return actor;
    } catch (error) {
      await actor.dispose().catch(() => undefined);
      throw error;
    }
  }

  public async ensureCouncilSignerRegistered(args: { client: ArgonClient }): Promise<boolean> {
    const tx = await this.globalCouncil.buildRegisterCouncilSignerTx(args.client);
    if (!tx) {
      return false;
    }

    await this.submitVaultingTx({
      client: args.client,
      tx,
    });
    return true;
  }

  public async ensureVaultReady(): Promise<void> {
    await this.myVault.load();
    if (this.myVault.createdVault) {
      return;
    }

    await this.myVault.recoverAccountVault({
      onProgress: () => undefined,
    });
    if (this.myVault.createdVault) {
      return;
    }

    const txInfo = await this.myVault.createNew({
      vaultSetup: this.config.vaultSetup,
      masterXpubPath: DEFAULT_MASTER_XPUB_PATH,
    });
    await txInfo.waitForPostProcessing;

    await this.myVault.load(true);
    if (this.myVault.createdVault) {
      return;
    }

    throw new Error(`AppVaultOperator could not recover or create a vault for ${this.walletKeys.treasuryAddress}.`);
  }

  public async bootstrapUpstreamOperator(args: { client: ArgonClient; operatorName: string }): Promise<void> {
    const { client } = args;
    const operatorName = args.operatorName.trim();
    const bootstrapStartedAt = Date.now();
    if (!operatorName) {
      throw new Error('An Operator name is required to bootstrap the upstream operator.');
    }

    const rewardConfig = await getOperationalRewardConfig(client);
    const positionsQuery = getCertificationPositionsQuery(client);
    let requiredSecuritization = this.config.vaultSetup.securitizationMicrogons;
    if (rewardConfig.treasuryMinimumBonds > requiredSecuritization) {
      requiredSecuritization = rewardConfig.treasuryMinimumBonds;
    }
    if (rewardConfig.operationalMinimumVaultSecuritization > requiredSecuritization) {
      requiredSecuritization = rewardConfig.operationalMinimumVaultSecuritization;
    }
    this.config.vaultSetup = { ...this.config.vaultSetup, securitizationMicrogons: requiredSecuritization };

    let requiredVaultingBalance = requiredSecuritization + 20n * BigInt(MICROGONS_PER_ARGON);
    if (!positionsQuery) requiredVaultingBalance += rewardConfig.treasuryMinimumBonds;

    const [existingTreasuryArgons, existingTreasuryArgonots] = await Promise.all([
      client.query.system.account(this.walletKeys.treasuryAddress),
      client.query.ownership.account(this.walletKeys.treasuryAddress),
    ]);
    if (existingTreasuryArgons.data.free < requiredVaultingBalance) {
      await sudoFundWallet({
        client,
        address: this.walletKeys.treasuryAddress,
        microgons: requiredVaultingBalance,
        micronots: existingTreasuryArgonots.free,
      });
    }

    await this.ensureVaultReady();

    const vault = this.myVault.createdVault;
    if (!vault) {
      throw new Error(`AppVaultOperator could not load a vault for ${this.walletKeys.treasuryAddress}.`);
    }
    if (vault.securitization < requiredSecuritization) {
      const txInfo = await this.myVault.setVaultSecuritization({ securitizationMicrogons: requiredSecuritization });
      await txInfo.waitForPostProcessing;
    }

    const existingOperationalAccount = await loadOperationalAccount(this.walletKeys, client);
    const existingProgress = getOperationalChainProgressFromAccount(existingOperationalAccount, rewardConfig);
    const existingSetup = await loadOperationalAccountSetup({
      client,
      walletKeys: this.walletKeys,
      vault,
    });

    const operatorIsReady =
      existingSetup.operatorName === operatorName &&
      existingSetup.vaultDelegateIsReady &&
      existingProgress.hasBitcoinLock &&
      existingProgress.hasTreasuryBondParticipation &&
      existingProgress.hasTreasuryUniswapTransfer &&
      existingProgress.isOperational &&
      existingProgress.availableAccessCodes > 0;

    const certification = await loadCertificationProgress({
      client,
      defaultAccountId: this.walletKeys.defaultArgonAddress,
      operationalAccountId: this.walletKeys.operationalAddress,
      operationalAccountPromise: Promise.resolve(existingOperationalAccount),
    });

    if (!existingOperationalAccount && !certification.hasTreasuryUniswapTransfer) {
      console.info('[dev-upstream] Setting treasury Uniswap transfer certification progress');
      const transferTotalsKey = client.query.crosschainTransfer.transferTotalsByAccount.key(
        this.walletKeys.treasuryAddress,
      );
      const transferTotals = await client.query.crosschainTransfer.transferTotalsByAccount(
        this.walletKeys.treasuryAddress,
      );
      const transferTotalsValue = client
        .createType('ArgonPrimitivesGatewayAccountTransferTotals', {
          ...transferTotals,
          microgonsIn: rewardConfig.treasuryMinimumUniswapTransfer,
          argonTransfersInCount: transferTotals.argonTransfersInCount || 1,
        })
        .toHex();

      await submitAndFinalize(
        client,
        client.tx.sudo.sudo(client.tx.system.setStorage([[transferTotalsKey, transferTotalsValue]])),
        sudo(),
        { useLatestNonce: true },
      );
      console.info(`[dev-upstream] Treasury Uniswap progress ready after ${Date.now() - bootstrapStartedAt}ms`);
    }

    if (positionsQuery) {
      if (!certification.hasTreasuryBonds || !certification.hasTreasuryBitcoin) {
        console.info('[dev-upstream] Setting treasury bond and Bitcoin certification progress');
        const positionOwner = existingOperationalAccount?.vaultAccount ?? this.walletKeys.defaultArgonAddress;
        const positionStorageKey = positionsQuery.key(positionOwner);
        if (!positionStorageKey) throw new Error('Treasury position storage key is unavailable');

        const position = await positionsQuery(positionOwner);

        // Dev certification must not create bond lots or Fissions, or change network quantities.
        const positionValue = client.createType('PalletTreasuryPositionsPosition', {
          ...position,
          bondPrincipal: bigIntMax(position?.bondPrincipal ?? 0n, rewardConfig.treasuryMinimumBonds),
          quantities: {
            ...position?.quantities,
            fissionLiquidity: bigIntMax(
              position?.quantities.fissionLiquidity ?? 0n,
              rewardConfig.treasuryMinimumBitcoin,
            ),
          },
        });

        await submitAndFinalize(
          client,
          client.tx.sudo.sudo(client.tx.system.setStorage([[positionStorageKey, positionValue.toHex()]])),
          sudo(),
          { useLatestNonce: true },
        );
        console.info(`[dev-upstream] Treasury certification progress ready after ${Date.now() - bootstrapStartedAt}ms`);
      }
    } else {
      if (!existingOperationalAccount) {
        if (!certification.hasTreasuryBitcoin) {
          console.info('[dev-upstream] Funding treasury Bitcoin certification lock');
          const existingLockIds = await BitcoinLock.idsByOwner(client, this.walletKeys.defaultArgonAddress);
          if (existingLockIds.length) {
            throw new Error(
              'Existing upstream Bitcoin locks have not met the funding requirement. Finish funding those locks before retrying bootstrap.',
            );
          }

          const satoshis = await this.#bitcoinLocks.satoshisForArgonLiquidity(rewardConfig.treasuryMinimumBitcoin);
          const txInfo = await this.#bitcoinLockCreate.submit({
            vault,
            satoshis,
            txSigner: await this.walletKeys.getLiquidLockingSigner(),
          });
          await txInfo.waitForPostProcessing;

          const blockHash = txInfo.tx.blockHash ?? (await txInfo.txResult.waitForInFirstBlock);
          const apiAt = runtimeClient(await client.at(blockHash));
          const { lock: treasuryLock } = await BitcoinLock.getBitcoinLockFromTxResult(apiAt, txInfo.txResult);

          const fundingAddress = BitcoinLocks.formatP2wshAddress(
            treasuryLock.p2wshScriptHashHex,
            this.#bitcoinLocks.bitcoinNetwork,
          );
          const minerAddress = createBitcoinAddress();
          sendBitcoinToAddress(fundingAddress, treasuryLock.securitizedSatoshis);
          generateBlocks(8, minerAddress);

          await waitFor(45e3, 'upstream treasury bitcoin funded', async () => {
            const currentLock = await BitcoinLock.get(client, treasuryLock.lockId);
            if (!currentLock?.fundedSatoshis) return;
            return currentLock;
          });
          console.info(`[dev-upstream] Treasury Bitcoin lock funded after ${Date.now() - bootstrapStartedAt}ms`);
        }

        if (!certification.hasTreasuryBonds) {
          console.info('[dev-upstream] Buying treasury certification bond');
          const bondTx = await TreasuryBonds.buildBuyBondTx({
            client,
            vaultId: vault.vaultId,
            bondPurchaseMicrogons: rewardConfig.treasuryMinimumBonds - (certification.treasuryBondAmount ?? 0n),
          });
          const txSigner = await this.walletKeys.getTreasurySigner();
          const txResult = await new TxSubmitter(client, bondTx, txSigner).submit({
            useLatestNonce: true,
          });
          await txResult.waitForFinalizedBlock;
          console.info(`[dev-upstream] Treasury bond ready after ${Date.now() - bootstrapStartedAt}ms`);
        }
      }

      console.info('[dev-upstream] Ensuring upstream Liquid');
      await this.ensureOperationalLiquid({ client });
      console.info(`[dev-upstream] Upstream Liquid ready after ${Date.now() - bootstrapStartedAt}ms`);
    }

    if (operatorIsReady) return;

    const registrationTx = await buildOperatorAccountRegistrationTx({
      walletKeys: this.walletKeys,
      accessProof: null,
      client,
    });
    if (registrationTx) {
      const txSigner = await this.walletKeys.getTreasurySigner();
      const txResult = await new TxSubmitter(client, registrationTx, txSigner).submit({
        useLatestNonce: true,
      });
      await txResult.waitForFinalizedBlock;
    }

    // Restart can find registration on the best chain before it is finalized.
    // A progress update must not overtake that registration on a replacement fork.
    await waitFor(120_000, 'upstream operational registration to finalize', async () => {
      const snapshot = await client.at(await client.rpc.chain.getFinalizedHead());
      const finalized = runtimeClient<typeof snapshot.raw, LiveRuntimeQueries>(snapshot.raw);
      return finalized.query.operationalAccounts.operationalAccounts(this.walletKeys.operationalAddress);
    });

    let accountBitcoinAmount = rewardConfig.treasuryMinimumBitcoin;
    if (rewardConfig.bitcoinLockSizeForUpgradeCode > accountBitcoinAmount) {
      accountBitcoinAmount = rewardConfig.bitcoinLockSizeForUpgradeCode;
    }

    await submitAndFinalize(
      client,
      client.tx.sudo.sudo(
        client.tx.operationalAccounts.forceSetProgress(
          this.walletKeys.operationalAddress,
          {
            uniswapArgonTransfersInAmount: rewardConfig.operationalMinimumUniswapTransfer,
            accountBitcoinAmount,
            accountVaultBondAmount: rewardConfig.treasuryMinimumBonds,
            vaultCreated: true,
            vaultBitcoinAmount: rewardConfig.bitcoinLockSizeForUpgradeCode,
            miningSeatCount: rewardConfig.miningSeatsPerUpgradeCode,
          },
          true,
        ),
      ),
      sudo(),
      { useLatestNonce: true },
    );

    if (!existingProgress.isOperational) {
      const txSigner = await this.walletKeys.getTreasurySigner();
      const activateResult = await new TxSubmitter(client, client.tx.operationalAccounts.activate(), txSigner).submit({
        useLatestNonce: true,
      });
      await activateResult.waitForFinalizedBlock;
    }

    const operationalAccount = await loadOperationalAccount(this.walletKeys, client);
    const progress = getOperationalChainProgressFromAccount(operationalAccount, rewardConfig);

    if (!progress.isOperational) {
      throw new Error('Upstream operational account did not become operational during bootstrap.');
    }
    if (progress.availableAccessCodes < 1) {
      throw new Error('Upstream operational account did not receive an access code during bootstrap.');
    }

    await activateOperationalAccountSetup({
      client,
      myVault: this.myVault,
      transactionTracker: this.transactionTracker,
      walletKeys: this.walletKeys,
      operatorName,
    });
    console.info(`[dev-upstream] Upstream operator bootstrap complete after ${Date.now() - bootstrapStartedAt}ms`);
  }

  public async ensureOperationalLiquid(args: { client: ArgonClient }): Promise<void> {
    const { client } = args;
    const finalizedBitcoin = await waitFor(45e3, 'upstream treasury finalized Bitcoin funding', async () => {
      const { api: finalizedClient } = await this.#miningFrames.blockWatch.getLatestFinalizedSnapshot();
      const currentFissions = await BitcoinFission.getAllByOwner(finalizedClient, this.walletKeys.defaultArgonAddress);
      if (currentFissions.length) return { currentFissions };

      const utxoIds = await BitcoinLock.idsByOwner(finalizedClient, this.walletKeys.defaultArgonAddress);
      const currentLocks = await BitcoinLock.getMany(finalizedClient, utxoIds);
      const currentLock = currentLocks.find(lock => lock && lock.fundedSatoshis > lock.fissionedSatoshis);
      if (!currentLock) return;
      return { currentFissions, currentLock };
    });
    if (finalizedBitcoin.currentFissions.length) return;

    const currentLock = finalizedBitcoin.currentLock;
    if (!currentLock) {
      throw new Error('AppVaultOperator has no funded Bitcoin available to create its Liquid.');
    }

    if (!this.#bitcoinLocks.getLockById(currentLock.lockId)) {
      await this.#bitcoinLocks.syncCurrentLocks({ requireComplete: true });
    }
    const lock = this.#bitcoinLocks.getLockById(currentLock.lockId);
    if (!lock) {
      throw new Error(`AppVaultOperator could not recover Bitcoin Lock #${currentLock.lockId}.`);
    }

    const txSigner = await this.walletKeys.getLiquidLockingSigner();
    const liquidTxInfo = await this.#bitcoinLiquidCreate.submit({
      allocations: [{ lock, satoshis: currentLock.fundedSatoshis - currentLock.fissionedSatoshis }],
      txSigner,
      client,
    });
    await liquidTxInfo.txResult.waitForFinalizedBlock;
    await liquidTxInfo.waitForPostProcessing;

    await this.#bitcoinFissions.refreshCurrent(client);
    if (!this.#bitcoinFissions.getAll().length) {
      throw new Error('AppVaultOperator Liquid was not published after finalization.');
    }
  }

  public async ensureCommittedArgonots(args: { amount: bigint }): Promise<void> {
    await this.ensureVaultReady();
    const { heldMicronots, encumberedMicronots } = this.myVault.data.argonotCommitment;
    const requiredMicronots = args.amount > encumberedMicronots ? args.amount : encumberedMicronots;
    if (heldMicronots >= requiredMicronots) return;

    const txInfo = await this.myVault.setCommittedArgonots(requiredMicronots);
    await txInfo.waitForPostProcessing;
  }

  public startOperationsUpgradePoller(args: { client: ArgonClient; routerHost: string; pollMs?: number }): {
    shutdown(): Promise<void>;
  } {
    const { client, routerHost } = args;
    const pollMs = args.pollMs ?? 5_000;
    const serverAuthClient = new ServerAuthClient(() => this.walletKeys);
    const abortController = new AbortController();
    let isStopped = false;

    const runPromise = (async () => {
      while (!isStopped) {
        try {
          const invites = await this.requestRouterJson<IListInvitesResponse>({
            serverAuthClient,
            routerHost,
            path: '/invites',
            init: { signal: abortController.signal },
          });

          for (const invite of invites.invites) {
            if (
              !invite.operationsUpgradeRequestedAt ||
              invite.accessProof ||
              !invite.defaultAccountId ||
              !invite.operationalAccountId
            ) {
              continue;
            }

            const certificationProgress = await loadCertificationProgress({
              client,
              defaultAccountId: invite.defaultAccountId,
              operationalAccountId: invite.operationalAccountId,
            });
            if (!hasCompletedTreasuryCertificationRequirements(certificationProgress)) {
              continue;
            }

            const operationalKeypair = await this.walletKeys.getOperationalSigner();
            const accessProof = createOperationalAccessProof(operationalKeypair, invite.operationalAccountId);

            await this.requestRouterJson<IInviteResponse>({
              serverAuthClient,
              routerHost,
              path: `/invites/${encodeURIComponent(invite.inviteCode)}/mark-operations-upgraded`,
              init: {
                method: 'POST',
                signal: abortController.signal,
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JsonExt.stringify({
                  signature: accessProof.signature,
                }),
              },
            });

            break;
          }
        } catch (error) {
          if (!isStopped) {
            console.warn('[dev-upstream] Unable to process requested operations upgrades.', error);
          }
        }

        if (!isStopped) {
          try {
            await delay(pollMs, undefined, { signal: abortController.signal });
          } catch (error) {
            if (!isStopped) throw error;
          }
        }
      }
    })();

    return {
      shutdown: async () => {
        isStopped = true;
        abortController.abort();
        await runPromise;
      },
    };
  }

  public async pollVaultAlerts(args: { signal: AbortSignal; pollMs?: number }): Promise<void> {
    const pollMs = args.pollMs ?? 1_000;
    await this.myVault.subscribe();

    while (!args.signal.aborted) {
      try {
        const notice = this.myVault.collectBuilder.getNotice();
        const hasVaultSubmission =
          (notice?.collectRevenue ?? 0n) > 0n ||
          (notice?.signatureCount ?? 0) > 0 ||
          (notice?.councilApprovalCount ?? 0) > 0;

        if (hasVaultSubmission && !notice?.processing) {
          const txInfo = await this.collect.collectVault({ moveTo: MoveTo.DefaultArgon });
          await txInfo?.waitForPostProcessing;
        }
      } catch (error) {
        console.warn('[dev-upstream] Unable to process vault alerts.', error);
      }

      try {
        await delay(pollMs, undefined, { signal: args.signal });
      } catch (error) {
        if (!args.signal.aborted) throw error;
      }
    }
  }

  public async registerMintingAuthority(args: {
    microgonCollateral: bigint;
    micronotCollateral: bigint;
    authorityIndex?: number;
    signer?: string;
    councilSigner?: string;
  }) {
    return await this.mintingAuthorities.register(args);
  }

  public async waitForMintingAuthorityRegistration(args: {
    client: ArgonClient;
    signingKey: string;
    timeoutMs?: number;
  }) {
    const { client, signingKey, timeoutMs = 120_000 } = args;
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      const authority = await client.query.crosschainTransfer.mintingAuthoritiesBySigner(signingKey);
      if (authority) return authority;
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }

    throw new Error(`Minting authority registration for ${signingKey} never appeared on chain.`);
  }

  public async approvePendingGatewayUpdates(): Promise<boolean> {
    const txInfo = await this.collect.collectVault({ moveTo: MoveTo.DefaultArgon });
    if (!txInfo) {
      return false;
    }

    await txInfo.waitForPostProcessing;
    return true;
  }

  public async relayApprovedGatewayUpdates(options?: GatewayRelayOptions) {
    return await this.globalCouncil.relayApprovedGatewayUpdates(options);
  }

  public async authorizeNextPendingTransfer(client: ArgonClient): Promise<boolean> {
    const finalizedClient = await client.at(await client.rpc.chain.getFinalizedHead());
    const pendingMintingAuthorizations = await this.mintingAuthorities.refresh(finalizedClient);
    const nextPending = pendingMintingAuthorizations[0];
    if (!nextPending) {
      return false;
    }

    const txInfo = await this.mintingAuthorities.authorize([nextPending.transferId]);
    await txInfo.waitForPostProcessing;
    return true;
  }

  public async getRequiredMintingAuthorityMicronotCollateral(args: {
    finalizedClient: ArgonApi;
    microgonCollateral: bigint;
  }): Promise<bigint> {
    const activeCouncilHash =
      await args.finalizedClient.query.crosschainTransfer.activeGlobalIssuanceCouncilByDestinationChain('Ethereum');
    if (!activeCouncilHash) {
      throw new Error('No active Ethereum council is available to price the minting authority collateral.');
    }

    const activeCouncil =
      await args.finalizedClient.query.crosschainTransfer.globalIssuanceCouncilByHash(activeCouncilHash);
    if (!activeCouncil) {
      throw new Error('The active Ethereum council snapshot could not be loaded for minting authority collateral.');
    }

    const epochMicrogonsPerArgonot = activeCouncil.epochMicrogonsPerArgonot;
    if (epochMicrogonsPerArgonot <= 0n) {
      throw new Error('The active Ethereum council has an invalid microgonsPerArgonot price floor.');
    }

    return (
      (args.microgonCollateral * BigInt(MICROGONS_PER_ARGON) + epochMicrogonsPerArgonot - 1n) / epochMicrogonsPerArgonot
    );
  }

  public async getEthereumMintingAuthorityStatus(args: {
    client: ArgonClient;
    priorStatus?: IEthereumMintingAuthorityStatus;
  }): Promise<IEthereumMintingAuthorityStatus> {
    const finalizedClient = await args.client.at(await args.client.rpc.chain.getFinalizedHead());
    const setup = args.priorStatus ?? (await this.readEthereumMintingAuthorityWalletSetup());
    const [chainConfig, activationRepaymentPricing, activeCouncilHash, authorityOption, pendingApprovals] =
      await Promise.all([
        finalizedClient.query.crosschainTransfer.chainConfigBySourceChain('Ethereum'),
        finalizedClient.query.crosschainTransfer.mintingAuthorityActivationRepaymentPricingByDestinationChain(
          'Ethereum',
        ),
        finalizedClient.query.crosschainTransfer.activeGlobalIssuanceCouncilByDestinationChain('Ethereum'),
        finalizedClient.query.crosschainTransfer.mintingAuthoritiesBySigner(setup.mintingAuthoritySigner),
        this.globalCouncil.refresh(finalizedClient),
      ]);

    const authority = authorityOption ?? undefined;
    const gatewayPauseReason = (await getEthereumGatewayPauseReason(finalizedClient)) ?? '';

    return {
      ...setup,
      authorityActive: authority?.state.type === 'Active',
      authorityPendingActivation: authority?.state.type === 'PendingActivation',
      gatewayPauseReason,
      hasActivationRepaymentPricing: activationRepaymentPricing !== null,
      hasActiveCouncil: activeCouncilHash !== null,
      hasEthereumChainConfig: chainConfig?.type === 'Evm',
      pendingApprovals: pendingApprovals.length,
    };
  }

  public async dispose(): Promise<void> {
    await this.#gatewayProverService.shutdown();
    await rm(this.#gatewayProofDirectory, { recursive: true, force: true });
    this.myVault.unsubscribe();
    this.globalCouncil.unsubscribe();
    this.mintingAuthorities.unsubscribe();
    await this.#bitcoinLocks.shutdown().catch(() => undefined);
    await this.transactionTracker.shutdown().catch(() => undefined);
    await this.#bitcoinFissions.shutdown();
    await this.#miningFrames.stop().catch(() => undefined);
    await this.#db.close();
  }

  private async submitVaultingTx(args: { client: ArgonClient; tx: SubmittableExtrinsic }): Promise<void> {
    const txSigner = await this.walletKeys.getVaultingSigner();
    const txResult = await new TxSubmitter(args.client, args.tx, txSigner).submit({
      useLatestNonce: true,
    });
    await txResult.waitForFinalizedBlock;
  }

  private async readEthereumMintingAuthorityWalletSetup(): Promise<IEthereumMintingAuthorityWalletSetup> {
    const delegateKeypair = await this.walletKeys.getVaultDelegateSigner();
    const mintingAuthorityHdPath = this.walletKeys.getMintingAuthorityEthereumHdPath(0);
    const [mintingAuthoritySigner, councilSigner] = await this.walletKeys.getEthereumAddresses([
      mintingAuthorityHdPath,
      this.walletKeys.councilSignerEthereumHdPath,
    ]);

    return {
      councilSigner,
      delegateAddress: delegateKeypair.address,
      mintingAuthoritySigner,
      vaultingAddress: this.walletKeys.vaultingAddress,
    };
  }

  private async requestRouterJson<T>(args: {
    serverAuthClient: ServerAuthClient;
    routerHost: string;
    path: string;
    init?: RequestInit;
  }): Promise<T> {
    let hasRetried = false;

    while (true) {
      const sessionId = await args.serverAuthClient.getAdminOperatorSessionId(args.routerHost);
      const url = new URL(`${args.routerHost}${args.path}`);
      url.searchParams.set('sessionId', sessionId);

      const response = await fetch(url, args.init);
      const rawBody = await response.text();
      if ((response.status === 401 || response.status === 403) && !hasRetried) {
        hasRetried = true;
        args.serverAuthClient.invalidateAdminOperatorSessionId(args.routerHost);
        continue;
      }
      if (!response.ok) {
        throw new Error(rawBody || `Router request failed (${response.status})`);
      }

      return JsonExt.parse<T>(rawBody);
    }
  }
}
