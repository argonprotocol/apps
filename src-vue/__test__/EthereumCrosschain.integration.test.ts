import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { EarningsCollect } from '../lib/EarningsCollect.ts';
import { AccountSecurityBatch } from '../lib/AccountSecurity.ts';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import {
  Currency,
  MoveTo,
  MainchainClients,
  MiningFrames,
  getLatestArgonFinalizedExecutionHeader,
  minimumVaultDelegateBalance,
  MoveToken,
  NetworkConfig,
  readAccountCommitment,
  readAccountCommitmentProgramState,
  Vault,
} from '@argonprotocol/apps-core';
import {
  startArgonTestNetwork,
  type StartedArgonTestNetwork,
} from '@argonprotocol/apps-core/__test__/startArgonTestNetwork.js';
import {
  getFinalizedClient,
  submitAndFinalize,
  sudoSubmitAndFinalize,
} from '@argonprotocol/apps-core/__test__/helpers/mainchain.ts';
import { sudoFundWallet } from '@argonprotocol/apps-core/__test__/helpers/sudoFundWallet.ts';
import { expectedRuntimeSpec, integrationAccountUri } from '@argonprotocol/apps-core/__test__/integrationNetwork.ts';
import {
  buildGatewayActivityReceiptProofPayloads,
  discoverMissingGatewayActivityLocators,
  EvmContracts,
  Keyring,
  toFixedNumber,
} from '@argonprotocol/mainchain';
import {
  sudo,
  teardown,
  TestEthereum,
  waitForExecutionReceipt,
  waitForFinalizedBeaconExecutionAtOrAbove,
} from '@argonprotocol/testing';
import { createPublicClient, createWalletClient, defineChain, http, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { DelegateSubmitLane, EthereumBeaconSyncService, EthereumGatewayProverService } from '@argonprotocol/apps-bot';
import BitcoinLocks from '../lib/BitcoinLocks.ts';
import { Config } from '../lib/Config.ts';
import { EthereumClient, loadEthereumChainConfig } from '../lib/EthereumClient.ts';
import { EthereumInboundTransferTracker } from '../lib/EthereumInboundTransferTracker.ts';
import { EthereumOutboundTransferTracker } from '../lib/EthereumOutboundTransferTracker.ts';
import { GlobalCouncil } from '../lib/GlobalCouncil.ts';
import { DEFAULT_MASTER_XPUB_PATH, MyVault } from '../lib/MyVault.ts';
import { MintingAuthorities } from '../lib/MintingAuthorities.ts';
import { WalletKeys } from '../lib/WalletKeys.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import { Vaults } from '../lib/Vaults.ts';
import { CrosschainInboundTransferStatus } from '../lib/db/CrosschainInboundTransfersTable.ts';
import { CrosschainOutboundTransferStatus } from '../lib/db/CrosschainOutboundTransfersTable.ts';
import { WalletType } from '../lib/Wallet.ts';
import { WalletForEthereum } from '../lib/WalletForEthereum.ts';
import { getFinalizedClient as getCurrentFinalizedClient, setMainchainClients } from '../stores/mainchain.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import {
  ensureDevEthereumBeaconBootstrapped,
  loadDevEthereumActivationRepaymentPricing,
  syncEthereumGatewayActiveCouncilToArgon,
} from '../../e2e/devEthereumRuntimeSetup.ts';
import { LinkFeeWallets } from '../lib/txs/AccountSecurity.linkFeeWallets.ts';
import { SetAccountCommitment } from '../lib/txs/AccountCommitment.set.ts';
import { RequestWithdrawableFunds } from '../lib/txs/AccountCommitment.requestWithdrawable.ts';

vi.mock('../lib/Env.ts', async () => {
  const actual = await vi.importActual<typeof import('../lib/Env.ts')>('../lib/Env.ts');
  return {
    ...actual,
    SERVER_ENV_VARS: {
      ...actual.SERVER_ENV_VARS,
      ETHEREUM_FINALITY_MILLIS: '16000',
    },
  };
});

const TEST_ACCOUNT = {
  address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address,
  balance: '100ETH',
  privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex,
} as const;
const TEST_WALLET_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TEST_PRICES = {
  btcUsdPrice: toFixedNumber(60_000, 18),
  argonUsdPrice: toFixedNumber(1, 18),
  argonotUsdPrice: toFixedNumber(1, 18),
  argonUsdTargetPrice: toFixedNumber(1, 18),
  argonTimeWeightedAverageLiquidity: toFixedNumber(1_000_000, 18),
};
const VAULT_SETUP = {
  ...(Config.getDefault('vaultSetup') as any),
  securitizationRatio: 1,
  securitizationMicrogons: 10_000_000n,
  committedMicronots: 0n,
  btcFlatFee: 1_000_000n,
  btcPctFee: 2.5,
};
const skipE2E = Boolean(JSON.parse(process.env.SKIP_E2E ?? '0'));
type EthereumEndpoints = Awaited<ReturnType<TestEthereum['launch']>>;
type EthereumMintingGatewayFixture = Awaited<ReturnType<TestEthereum['deployMintingGatewayFixture']>>;
type TestEthereumPublicClient = ReturnType<typeof createEthereumPublicClient>;
type TestEthereumWalletClient = ReturnType<typeof createEthereumWalletClient>;

// prettier-ignore
describe.skipIf(skipE2E || !TestEthereum.isInstalled())('EthereumCrosschain integration', { tags: ['isolated-argon-network'], timeout: 240e3 }, () => {
  let ethereum: TestEthereum;
  let network: StartedArgonTestNetwork;
  let mainchainClients: MainchainClients;
  const walletKeys = createMockWalletKeys(TEST_WALLET_MNEMONIC);
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let client: Awaited<ReturnType<MainchainClients['get']>>;
  let currency: Currency;
  let miningFrames: MiningFrames;
  let transactionTracker: TransactionTracker;
  let config: Config;
  let submitLane: DelegateSubmitLane;
  let beaconSyncService: EthereumBeaconSyncService;
  let gatewayProverService: EthereumGatewayProverService;
  let gatewayProofDirectory: string;
  let ethereumClient: EthereumClient;
  let tracker: EthereumInboundTransferTracker;
  let outboundTracker: EthereumOutboundTransferTracker;
  let bitcoinLocks: BitcoinLocks;
  let globalCouncil: GlobalCouncil;
  let mintingAuthorities: MintingAuthorities;
  let vaults: Vaults;
  let myVault: MyVault;
  let delegateKeypair: Awaited<ReturnType<typeof walletKeys.getVaultDelegateSigner>>;
  let publicClient: TestEthereumPublicClient;
  let deployerClient: Pick<TestEthereumWalletClient, 'writeContract'>;
  let chain: ReturnType<typeof defineChain>;
  let endpoints: EthereumEndpoints;
  let gatewayAddress: Address;
  let argonTokenAddress: Address;
  let argonotTokenAddress: Address;
  const deployer: PrivateKeyAccount = privateKeyToAccount(TEST_ACCOUNT.privateKey);
  let didQueueMintingAuthorityActivation = false;
  let didActivateMintingAuthority = false;
  let didTransferArgonToEthereum = false;

  beforeAll(async () => {
    gatewayProofDirectory = await mkdtemp(join(tmpdir(), 'ethereum-crosschain-proofs-'));
    network = await startArgonTestNetwork(`ethereum-crosschain-${randomUUID()}`, {
      profiles: ['bob'],
      chainStartTimeoutMs: 120_000,
      chainStartPollMs: 250,
    });
    mainchainClients = new MainchainClients(network.archiveUrl, () => false);
    setMainchainClients(mainchainClients);
    NetworkConfig.setNetwork('dev-docker');

    const [councilSignerAddress] = await walletKeys.getEthereumAddresses([walletKeys.councilSignerEthereumHdPath]);
    ethereum = new TestEthereum(
      undefined,
      undefined,
      fileURLToPath(new URL('../../e2e/ethereum', import.meta.url)),
    );
    endpoints = await ethereum.launch({
      preset: 'minimal',
      secondsPerSlot: 1,
      waitForFinalization: false,
      prefundedAccounts: {
        [TEST_ACCOUNT.address]: {
          balance: TEST_ACCOUNT.balance,
        },
        // The app wallet needs ETH for gateway tx gas, even when token balances come from Argon.
        [walletKeys.coreEthereumAddress]: {
          balance: TEST_ACCOUNT.balance,
        },
        [councilSignerAddress as Address]: {
          balance: TEST_ACCOUNT.balance,
        },
      },
    });
    const fixture: EthereumMintingGatewayFixture = await ethereum.deployMintingGatewayFixture({
      deployerPrivateKey: TEST_ACCOUNT.privateKey,
    });
    const chainId = Number.parseInt(endpoints.chainId, 16);
    chain = defineChain({
      id: chainId,
      name: 'argon-test-ethereum',
      nativeCurrency: {
        name: 'Ether',
        symbol: 'ETH',
        decimals: 18,
      },
      rpcUrls: {
        default: {
          http: [endpoints.executionRpcUrl],
        },
      },
    });
    publicClient = createEthereumPublicClient(chain, endpoints.executionRpcUrl);
    deployerClient = createEthereumWalletClient(deployer, chain, endpoints.executionRpcUrl);
    gatewayAddress = fixture.gatewayAddress;
    argonTokenAddress = fixture.argonTokenAddress;
    argonotTokenAddress = fixture.argonotTokenAddress;
    NetworkConfig.setRuntimeOverride('dev-docker', {
      ethereumNetwork: {
        executionRpcUrls: [endpoints.executionRpcUrl],
        finalityBlocks: 16,
      },
    });

    const mainchainClient = await mainchainClients.get(false);
    await sudoSubmitAndFinalize(
      mainchainClient,
      mainchainClient.tx.crosschainTransfer.setChainConfig('Ethereum', {
        Evm: {
          chainId,
          gateway: fixture.gatewayAddress,
          argonToken: fixture.argonTokenAddress,
          argonotToken: fixture.argonotTokenAddress,
        },
      }),
    );
    await submitAndFinalize(
      mainchainClient,
      mainchainClient.tx.balances.transferKeepAlive(
        (await walletKeys.getVaultDelegateSigner()).address,
        minimumVaultDelegateBalance * 2n,
      ),
      sudo(),
    );
    await ensureDevEthereumBeaconBootstrapped(mainchainClient, endpoints.beaconApiUrl, sudo(), {
      minimumFinalizedSlot: 64n,
    });

    db = await createTestDb();
    client = await mainchainClients.get(false);
    expect(client.runtimeVersion.specVersion.toNumber()).toBe(expectedRuntimeSpec);

    await sudoFundWallet({
      client,
      // The collapsed wallet model uses the default Argon account for vaulting.
      address: walletKeys.defaultArgonAddress,
      microgons: 100_000_000n,
      micronots: 10_000_000n,
    });

    const currentTick = await client.query.ticks.currentTick();
    await submitAndFinalize(
      client,
      client.tx.priceIndex.submit(
        {
          ...TEST_PRICES,
          tick: BigInt(currentTick),
        },
        null,
        null,
      ),
      new Keyring({ type: 'sr25519' }).addFromUri('//Eve//oracle'),
    );

    currency = new Currency(mainchainClients);
    await currency.fetchMainchainRates();

    miningFrames = new MiningFrames(mainchainClients);
    transactionTracker = new TransactionTracker(Promise.resolve(db), miningFrames.blockWatch);
    delegateKeypair = await walletKeys.getVaultDelegateSigner();
    submitLane = new DelegateSubmitLane(delegateKeypair);
    submitLane.client = client;

    beaconSyncService = new EthereumBeaconSyncService(client, {
      beaconApiUrl: ethereum.beaconApiUrl,
      pollMs: 1_000,
      submitLane,
    });
    await beaconSyncService.start();
    gatewayProverService = new EthereumGatewayProverService(submitLane, miningFrames.blockWatch, gatewayProofDirectory, {
      backgroundSweepMs: 1_000,
      shouldApplySharedRelayStagger: false,
    });
    ethereumClient = new EthereumClient(walletKeys, ethereum.executionRpcUrl!);
    tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      transactionTracker,
      miningFrames.blockWatch,
      walletKeys,
      ethereumClient,
      {
        getEthereumRelayStatus: () => gatewayProverService.getRelayStatus(),
        requestEthereumGatewayCatchUp: request => gatewayProverService.runToCheckpoint(request),
      },
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: async () => ({ outcome: 'Noop' }),
      },
    );
    bitcoinLocks = new BitcoinLocks(
      Promise.resolve(db),
      walletKeys,
      miningFrames.blockWatch,
      currency,
      transactionTracker,
    );
    globalCouncil = new GlobalCouncil(Promise.resolve(db), walletKeys, miningFrames, async () => {});
    mintingAuthorities = new MintingAuthorities(Promise.resolve(db), walletKeys, miningFrames, transactionTracker, async () => {});
    outboundTracker = new EthereumOutboundTransferTracker(
      Promise.resolve(db),
      transactionTracker,
      miningFrames.blockWatch,
      walletKeys,
      () => new AccountSecurityBatch(async () => {}), ethereumClient,
    );
    vaults = new Vaults('dev-docker', currency, miningFrames);
    myVault = new MyVault(
      Promise.resolve(db),
      vaults,
      walletKeys,
      transactionTracker,
      bitcoinLocks,
      miningFrames,
      globalCouncil,
      mintingAuthorities,
    () => { throw new Error('Flexible-asset reads are not used by this fixture.'); },
      new LinkFeeWallets(walletKeys, transactionTracker),
    );
    Object.assign(vaults, {
      load: async () => {},
      updateRevenue: async () => ({}),
    });

    config = new Config(Promise.resolve(db));
    await config.load();
    const chainConfig = await loadEthereumChainConfig();
    if (!chainConfig) {
      throw new Error('Ethereum transfer gateway is not configured on this network.');
    }
    await walletKeys.configureEthereumSignerPolicy({
      chainId: chainConfig.chainId,
      gatewayAddress: chainConfig.gatewayAddress,
      tokenAddresses: [chainConfig.argonTokenAddress, chainConfig.argonotTokenAddress],
    });
    await myVault.load();
  }, 12 * 60_000);

  afterAll(async () => {
    await gatewayProverService?.shutdown().catch(() => undefined);
    if (gatewayProofDirectory) await rm(gatewayProofDirectory, { recursive: true, force: true });
    await beaconSyncService?.shutdown().catch(() => undefined);
    myVault?.unsubscribe();
    await bitcoinLocks?.shutdown().catch(() => undefined);
    await miningFrames?.stop().catch(() => undefined);
    NetworkConfig.clearRuntimeOverride('dev-docker');
    await mainchainClients?.disconnect();
    await teardown();
  });

  it.sequential(
    'creates the vault and queues minting authority activation',
    async () => {
      const vaultCreation = await myVault.createNew({
        masterXpubPath: DEFAULT_MASTER_XPUB_PATH,
        vaultSetup: VAULT_SETUP,
      });
      await vaultCreation.txResult.waitForFinalizedBlock;
      await vaultCreation.waitForPostProcessing;

      const finalizedClient = await getFinalizedClient(client);
      const [councilSignerAddress, mintingAuthoritySigner] = await walletKeys.getEthereumAddresses([
        walletKeys.councilSignerEthereumHdPath,
        walletKeys.getMintingAuthorityEthereumHdPath(0),
      ]);
      const councilSigner = (
        await finalizedClient.query.crosschainTransfer.councilSignerByDestinationChainAndAccountId(
          'Ethereum',
          walletKeys.vaultingAddress,
        )
      )?.toLowerCase();
      expect(councilSigner).toBe(councilSignerAddress.toLowerCase());
      expect(councilSignerAddress.toLowerCase()).not.toBe(walletKeys.coreEthereumAddress.toLowerCase());
      expect(mintingAuthoritySigner.toLowerCase()).not.toBe(walletKeys.coreEthereumAddress.toLowerCase());
      expect(mintingAuthoritySigner.toLowerCase()).not.toBe(councilSignerAddress.toLowerCase());

      await submitAndFinalize(
        client,
        Vault.buildSetArgonotSecuritizationTx(client, 1_000_000n),
        await walletKeys.getVaultingSigner(),
        { useLatestNonce: true },
      );
      await sudoSubmitAndFinalize(
        client,
        client.tx.crosschainTransfer.setMintingAuthorityActivationRepaymentPricing(
          'Ethereum',
          await loadDevEthereumActivationRepaymentPricing({
            finalizedClient,
            executionRpcUrl: endpoints.executionRpcUrl,
          }),
        ),
      );
      await sudoSubmitAndFinalize(
        client,
        client.tx.crosschainTransfer.forceSetGlobalIssuanceCouncil('Ethereum', 0, [walletKeys.vaultingAddress]),
      );

      const updatedFinalizedClient = await getFinalizedClient(client);
      const syncResult = await syncEthereumGatewayActiveCouncilToArgon({
        finalizedClient: updatedFinalizedClient,
        gatewayAddress,
        publicClient,
        sendCurrentCouncil: async currentCouncil => {
          return await deployerClient.writeContract({
            account: deployer,
            chain,
            address: gatewayAddress,
            abi: EvmContracts.mintingGatewayArtifact.abi,
            functionName: 'forceUpdateActiveCouncil',
            args: [
              currentCouncil,
              currentCouncil.epochMicrogonsPerArgonot,
              currentCouncil.inflationPercentSinceLaunch ?? 0n,
            ],
          });
        },
      });
      expect(syncResult.status).toBe('synced');
      await sudoSubmitAndFinalize(client, client.tx.crosschainTransfer.setMinimumMintingAuthorityValue('Ethereum', 1));

      const registerTx = await mintingAuthorities.register({
        microgonCollateral: 0n,
        micronotCollateral: 1_000_000n,
        councilSigner: councilSignerAddress,
      });
      await registerTx.txResult.waitForFinalizedBlock;
      await registerTx.waitForPostProcessing;

      await globalCouncil.refresh(await getFinalizedClient(client));
      expect(mintingAuthorities.data.authorities).toHaveLength(1);
      expect(mintingAuthorities.data.authorities[0]?.isPendingActivation).toBe(true);
      expect(globalCouncil.data.pendingApprovals).toHaveLength(1);

      didQueueMintingAuthorityActivation = true;
    },
    420_000,
  );

  it.sequential(
    'approves the activation and proves the authority active',
    async () => {
      if (!didQueueMintingAuthorityActivation) {
        throw new Error('Run the whole EthereumCrosschain integration suite. Phase 1 must complete before phase 2.');
      }

      const collectTx = await new EarningsCollect(myVault, transactionTracker, new WalletsForArgon({ walletKeys, dbPromise: Promise.resolve(db), blockWatch: miningFrames.blockWatch, currency })).collectVault({ moveTo: MoveTo.DefaultArgon });
      if (!collectTx) throw new Error('Expected the pending council approval to produce a collect transaction.');
      await collectTx.txResult.waitForFinalizedBlock;
      await collectTx.waitForPostProcessing;
      expect(collectTx.tx.extrinsicType).toBe('CrosschainTransferApproveCouncil');

      await globalCouncil.relayApprovedGatewayUpdates();
      await vi.waitFor(async () => {
        const relayedApprovalsNonce = (await publicClient.readContract({
          address: gatewayAddress,
          abi: EvmContracts.mintingGatewayArtifact.abi,
          functionName: 'argonApprovalsNonce',
        })) as bigint;
        expect(relayedApprovalsNonce).toBe(1n);
      }, 30_000);

      const latestExecutionBlockNumber = (await publicClient.getBlock()).number;
      expect(latestExecutionBlockNumber).toBeDefined();

      await waitForFinalizedBeaconExecutionAtOrAbove(ethereum, latestExecutionBlockNumber, {
        minimumFinalizedSlot: 64n,
      });
      await vi.waitFor(async () => {
        await beaconSyncService.runOnce();
        const anchor = await getLatestArgonFinalizedExecutionHeader(client);
        expect(anchor.blockNumber).toBeGreaterThanOrEqual(latestExecutionBlockNumber);
      }, 120_000);

      const locators = await discoverMissingGatewayActivityLocators({
        executionRpcUrl: ethereum.executionRpcUrl!,
        gatewayAddress,
        finalizedExecutionBlockNumber: latestExecutionBlockNumber,
        minimumGatewayActivityNonce: 1n,
      });
      const { payloads } = await buildGatewayActivityReceiptProofPayloads(client.raw, {
        executionRpcUrl: ethereum.executionRpcUrl!,
        gatewayAddress,
        locators,
      });
      expect(payloads).toHaveLength(1);
      const activationProofPayload = payloads[0];
      expect(activationProofPayload).toBeDefined();
      expect(activationProofPayload.gatewayActivityNonceRange).toEqual({ start: 1n, end: 1n });
      expect(activationProofPayload.activities).toHaveLength(1);
      expect(activationProofPayload.activities[0]?.kind).toBe('MintingAuthorityActivated');

      await vi.waitFor(async () => {
        await beaconSyncService.runOnce();
        const response = await gatewayProverService.runToCheckpoint({
          sourceChain: 'Ethereum',
          throughGatewayActivityNonce: 1n,
        });
        if (response.outcome === 'Rejected') {
          throw new Error(response.reason);
        }

        await mintingAuthorities.refresh(await getFinalizedClient(client));
        expect(mintingAuthorities.data.authorities[0]?.isActive).toBe(true);
      }, 120_000);

      didActivateMintingAuthority = true;
    },
    420_000,
  );

  it.sequential(
    'transfers Argon to Ethereum, authorizes it, and proves finalization back',
    async () => {
      if (!didActivateMintingAuthority) {
        throw new Error('Run the whole EthereumCrosschain integration suite. Phase 2 must complete before phase 3.');
      }

      const amount = 10_000n;
      const sourceWalletType = WalletType.argon;
      const ethereumWallet = new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true);
      const finalizedClient = await getFinalizedClient(client);
      const startingAccount = await finalizedClient.query.system.account(walletKeys.defaultArgonAddress);
      const availableAmount = startingAccount.data.free;
      const quote = await outboundTracker.quoteTransferOut({
        amount,
        availableAmount,
        moveToken: MoveToken.ARGN,
        sourceWalletType,
        ethereumWallet,
      });
      expect(quote.amountToTransfer).toBe(amount);
      expect(quote.amountToSpend).toBe(amount + quote.mintingAuthorityTip + quote.transactionFeeMicrogons);

      const transfer = await outboundTracker.startMove({
        amount: quote.amountToTransfer,
        amountToSpend: quote.amountToSpend,
        availableAmount,
        moveToken: MoveToken.ARGN,
        sourceWalletType,
        ethereumWallet,
      });
      expect(transfer).toBeDefined();
      const outboundTransferId = transfer!.id;
      await vi.waitFor(async () => {
        const activeTransfer = outboundTracker.getTransfer(outboundTransferId);
        if (activeTransfer?.transferState.error) throw new Error(activeTransfer.transferState.error);
        const persisted = await db.crosschainOutboundTransfersTable.get(outboundTransferId);
        expect(persisted?.status).toBe(CrosschainOutboundTransferStatus.RequestFinalizedOnArgon);
        expect(persisted?.amount).toBe(amount);
      }, 120_000);

      const request = await db.crosschainOutboundTransfersTable.get(outboundTransferId);
      const transferId = request!.transferId!;
      const requestFinalizedClient = await getFinalizedClient(client);
      const chainTransfer = await requestFinalizedClient.query.crosschainTransfer.transferOutById(transferId);
      expect(chainTransfer?.amount).toBe(amount);
      expect(chainTransfer?.mintingAuthorityTip).toBe(quote.mintingAuthorityTip);
      const accountAfterTransfer = await requestFinalizedClient.query.system.account(walletKeys.defaultArgonAddress);
      const senderDebit = availableAmount - accountAfterTransfer.data.free;
      expect(senderDebit).toBeGreaterThan(amount + quote.mintingAuthorityTip);

      await mintingAuthorities.refresh(await getFinalizedClient(client));
      const pendingMintingAuthorization = mintingAuthorities.data.pendingMintingAuthorizations[0];
      expect(pendingMintingAuthorization).toBeDefined();
      expect(pendingMintingAuthorization.transferId).toBe(transferId);

      const startingEthereumBalance = BigInt(
        (await publicClient.readContract({
          address: argonTokenAddress,
          abi: EvmContracts.argonTokenArtifact.abi,
          functionName: 'balanceOf',
          args: [walletKeys.coreEthereumAddress as Address],
        })) as bigint,
      );

      const authorizeTx = await mintingAuthorities.authorize();
      await authorizeTx.txResult.waitForFinalizedBlock;
      await authorizeTx.waitForPostProcessing;
      expect(pendingMintingAuthorization.moveToken).toBe(MoveToken.ARGN);

      await vi.waitFor(async () => {
        const activeTransfer = outboundTracker.getTransfer(outboundTransferId);
        if (activeTransfer?.transferState.error) {
          throw new Error(activeTransfer.transferState.error);
        }

        const persisted = await db.crosschainOutboundTransfersTable.getByTransferId(transferId);
        expect(persisted).toMatchObject({
          transferId,
          destinationChain: 'Ethereum',
          amount,
          mintingAuthorizedMicrogons: pendingMintingAuthorization.microgonCollateral,
          mintingAuthorizedMicronots: pendingMintingAuthorization.micronotCollateral,
          status: CrosschainOutboundTransferStatus.TransferFinalizedOnTargetChain,
        });
        expect(persisted?.mintingAuthorizedArgonBlockNumber).toBeGreaterThanOrEqual(authorizeTx.tx.blockHeight!);
        expect(persisted?.finalizeRequestJson?.amount).toBe(amount);
        expect(activeTransfer?.transferState.progress.overallProgressPct).toBe(100);
        expect(activeTransfer?.transferState.isSubmitting).toBe(false);
      }, 120_000);

      const finalizedOutbound = await db.crosschainOutboundTransfersTable.getByTransferId(transferId);
      expect(finalizedOutbound?.targetBlockNumber).toBeDefined();
      expect(finalizedOutbound?.targetBlockNumber).not.toBeNull();
      expect(finalizedOutbound?.gatewayActivityNonce).toBeDefined();
      expect(finalizedOutbound?.gatewayActivityNonce).not.toBeNull();

      const finalizeReceipt = await waitForMinedExecutionReceipt(ethereum, finalizedOutbound!.targetTxHash!);
      const finalizedTransferId = EvmContracts.hashMintingGatewayTransferOutOfArgonRequest(
        pendingMintingAuthorization.finalizeRequest,
      );
      const [isFinalizedTransferOut, argonBalance, argonotBalance] = await Promise.all([
        publicClient.readContract({
          address: gatewayAddress,
          abi: EvmContracts.mintingGatewayAbi,
          functionName: 'finalizedTransferOutOfArgonIds',
          args: [finalizedTransferId],
        }),
        publicClient.readContract({
          address: argonTokenAddress,
          abi: EvmContracts.argonTokenArtifact.abi,
          functionName: 'balanceOf',
          args: [walletKeys.coreEthereumAddress as Address],
        }),
        publicClient.readContract({
          address: argonotTokenAddress,
          abi: EvmContracts.argonotTokenArtifact.abi,
          functionName: 'balanceOf',
          args: [walletKeys.coreEthereumAddress as Address],
        }),
      ]);
      const finalArgonBalance = BigInt(argonBalance as bigint);
      const finalArgonotBalance = BigInt(argonotBalance as bigint);
      const expectedFinalArgonBalance =
        startingEthereumBalance + amount * EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE;
      if (finalArgonBalance !== expectedFinalArgonBalance) {
        throw new Error(
          JSON.stringify({
            request: pendingMintingAuthorization.finalizeRequest,
            targetTxHash: finalizedOutbound!.targetTxHash,
            receiptStatus: finalizeReceipt.status,
            isFinalizedTransferOut,
            startingEthereumBalance: startingEthereumBalance.toString(),
            finalArgonBalance: finalArgonBalance.toString(),
            finalArgonotBalance: finalArgonotBalance.toString(),
            expectedFinalArgonBalance: expectedFinalArgonBalance.toString(),
            logs: finalizeReceipt.logs.map(log => ({
              address: log.address,
              topic0: log.topics[0],
            })),
          }),
        );
      }
      expect(finalArgonBalance).toBe(expectedFinalArgonBalance);

      await waitForFinalizedBeaconExecutionAtOrAbove(ethereum, BigInt(finalizedOutbound!.targetBlockNumber!), {
        minimumFinalizedSlot: 64n,
      });
      await vi.waitFor(async () => {
        await beaconSyncService.runOnce();
        const anchor = await getLatestArgonFinalizedExecutionHeader(client);
        expect(anchor.blockNumber).toBeGreaterThanOrEqual(BigInt(finalizedOutbound!.targetBlockNumber!));
      }, 120_000);

      await vi.waitFor(async () => {
        await beaconSyncService.runOnce();
        const response = await gatewayProverService.runToCheckpoint({
          sourceChain: 'Ethereum',
          throughGatewayActivityNonce: finalizedOutbound!.gatewayActivityNonce!,
        });
        if (response.outcome === 'Rejected') {
          throw new Error(response.reason);
        }

        const transferOption = await getFinalizedClient(client).then(nextClient =>
          nextClient.query.crosschainTransfer.transferOutById(transferId),
        );
        expect(transferOption).toBeNull();
      }, 120_000);

      await mintingAuthorities.refresh(await getFinalizedClient(client));
      const authority = mintingAuthorities.data.authorities[0];
      expect(authority).toBeDefined();
      expect(mintingAuthorities.data.pendingMintingAuthorizations).toHaveLength(0);
      expect(authority.pendingReservedMicrogonCollateral).toBe(0n);
      expect(authority.pendingReservedMicronotCollateral).toBe(0n);
      expect(authority.gatewayRemainingMicronotCollateral).toBe(990_000n);
      expect(authority.gatewayRemainingMicronotCollateral - authority.pendingReservedMicronotCollateral).toBe(990_000n);

      expect(outboundTracker.getTransfer(outboundTransferId)?.persistedRecord?.transferId).toBe(transferId);
      didTransferArgonToEthereum = true;
    },
    420_000,
  );

  it.sequential(
    'transfers from Ethereum back to Argon and finalizes it',
    async () => {
      if (!didTransferArgonToEthereum) {
        throw new Error('Run the whole EthereumCrosschain integration suite. Phase 3 must complete before phase 4.');
      }

      const amountBaseUnits = 10_000n * EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE;
      const startingBalance = await submitLane.client.query.system
        .account(walletKeys.defaultArgonAddress)
        .then(x => x.data.free);
      const transfer = await tracker.startMove({
        moveToken: MoveToken.ARGN,
        amountBaseUnits,
        targetWalletType: WalletType.argon,
        ethereumWallet: new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true),
      });
      expect(transfer).toBeDefined();

      await vi.waitFor(async () => {
        const activeTransfer = tracker.getTransfer(transfer!.id);
        if (activeTransfer?.transferState.error) {
          throw new Error(activeTransfer.transferState.error);
        }

        const persisted = await db.crosschainInboundTransfersTable.get(transfer!.id);
        if (persisted?.gatewayActivityNonce) {
          await beaconSyncService.runOnce();
          const response = await gatewayProverService.runToCheckpoint({
            sourceChain: 'Ethereum',
            throughGatewayActivityNonce: persisted.gatewayActivityNonce,
          });
          if (response.outcome === 'Rejected') {
            throw new Error(response.reason);
          }
        }

        expect(persisted).toMatchObject({
          id: transfer!.id,
          token: MoveToken.ARGN,
          argonDestinationAddress: walletKeys.defaultArgonAddress,
          status: CrosschainInboundTransferStatus.ArgonFinalized,
        });
        expect(persisted?.sourceTxHash).toBeTruthy();
        expect(persisted?.sourceBlockNumber).toBeGreaterThan(0);
        expect(persisted?.gatewayActivityNonce).toBe(3n);
      }, 120_000);

      await vi.waitFor(async () => {
        const balance = await submitLane.client.query.system
          .account(walletKeys.defaultArgonAddress)
          .then(x => x.data.free);
        expect(balance).toBe(startingBalance + 10_000n);
      }, 30_000);

      const transferState = tracker.getTransferStateForToken(MoveToken.ARGN);
      expect(transferState.isSubmitting).toBe(false);
      expect(transferState.hasPersistedTransfer).toBe(false);
      expect(transferState.targetWalletType).toBe(WalletType.argon);
      expect(transferState.progress.overallProgressPct).toBe(100);
      expect(transferState.error).toBe('');
    },
    420_000,
  );

  it.sequential.each([MoveToken.ARGN, MoveToken.ARGNOT] as const)(
    'transfers the maximum %s balance with and without a commitment',
    async moveToken => {
      if (!didActivateMintingAuthority) {
        throw new Error('Run the whole EthereumCrosschain integration suite. The minting authority must be active.');
      }

      for (const committed of [false, true]) {
        // This fixture has no oracle; each transfer needs a price within the runtime's window.
        await submitAndFinalize(
          client,
          client.tx.priceIndex.submit(
            { ...TEST_PRICES, tick: BigInt(await client.query.ticks.currentTick()) },
            null,
            null,
          ),
          new Keyring({ type: 'sr25519' }).addFromUri('//Eve//oracle'),
        );

        const senderKeys = WalletKeys.fromMnemonic(TEST_WALLET_MNEMONIC, {
          substrateSuri: integrationAccountUri(
            inject('argonIntegrationRunId'),
            import.meta.filename,
            `maximum-${moveToken}-${committed}`,
          ),
        });
        const sender = await senderKeys.getDefaultArgonSigner();
        const heldAmount = committed ? 200_000n : 0n;
        const asset = moveToken === MoveToken.ARGN ? 'Argon' : 'Argonot';
        await sudoFundWallet({
          client,
          address: sender.address,
          microgons: committed ? 1_000_000n : 200_000n,
          micronots: committed ? 200_000n : 100_000n,
        });
        const ethereumWallet = new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true);
        const senderTracker = new EthereumOutboundTransferTracker(
          Promise.resolve(db),
          transactionTracker,
          miningFrames.blockWatch,
          senderKeys,
          () => new AccountSecurityBatch(async () => {}),
          ethereumClient,
        );

        try {
          let sourceGas = 0n;
          let minimumBalance = client.consts.ownership.existentialDeposit;
          let tokenAddress = argonotTokenAddress;
          if (moveToken === MoveToken.ARGN) {
            minimumBalance = client.consts.balances.existentialDeposit;
            tokenAddress = argonTokenAddress;
          }

          if (committed) {
            if ((await readAccountCommitmentProgramState(await getCurrentFinalizedClient(client))) === 'Inactive') {
              await sudoSubmitAndFinalize(client, client.tx.accountCommitments.activate());
            }
            const historyStart = await client.query.accountCommitments.investmentHistoryBackfilledToBlock();
            if (historyStart) {
              await sudoSubmitAndFinalize(client, client.tx.accountCommitments.importInvestment(historyStart, [], true));
            }
            const commitmentWallets = new WalletsForArgon({ walletKeys: senderKeys, dbPromise: Promise.resolve(db), blockWatch: miningFrames.blockWatch, currency });
            const enrollment = await new SetAccountCommitment(senderKeys, transactionTracker, commitmentWallets).submit({
              client,
              txSigner: sender,
              terms: {
                noticeFrames: 1,
                exitCirculation: client.consts.accountCommitments.programExitCirculation,
              },
              withdrawableArgons: 0n,
              withdrawableArgonots: 0n,
            });
            await enrollment.waitForPostProcessing;

            const withdrawal = await new RequestWithdrawableFunds(transactionTracker).submit({
              client,
              txSigner: sender,
              asset,
              amount: heldAmount,
            });
            await withdrawal.waitForPostProcessing;
            await vi.waitFor(async () => {
              const commitment = await readAccountCommitment(await getCurrentFinalizedClient(client), sender.address);
              expect(commitment).toEqual(
                expect.objectContaining({
                  status: 'ready',
                  held: expect.objectContaining({ [asset]: { total: heldAmount, eligible: heldAmount } }),
                }),
              );
            }, 60_000);

            const fees = await senderTracker.estimateArgonFees({
              amount: heldAmount,
              moveToken,
              sourceWalletType: WalletType.argon,
              ethereumWallet,
            });
            if (moveToken === MoveToken.ARGN) sourceGas = fees.transactionFeeMicrogons;
            let looseAmount = sourceGas + minimumBalance;
            let looseBalance = client.tx.ownership.forceSetBalance(sender.address, looseAmount);
            if (moveToken === MoveToken.ARGN)
              looseBalance = client.tx.balances.forceSetBalance(sender.address, looseAmount);
            await sudoSubmitAndFinalize(client, looseBalance);

            await expect(
              senderTracker.quoteTransferOut({
                amount: heldAmount / 2n,
                availableAmount: heldAmount + looseAmount,
                eligibleCommitmentAmount: heldAmount,
                heldAmount,
                moveToken,
                sourceWalletType: WalletType.argon,
                ethereumWallet,
              }),
            ).rejects.toThrow(`Keep some ${moveToken} usable in app to cover transfer fees and the minimum balance.`);

            const nonce = await client.query.crosschainTransfer.nextTransferOutNonceBySendingAccountId(sender.address);
            await expect(
              submitAndFinalize(
                client,
                client.tx.crosschainTransfer.transferOut('Ethereum', asset, ethereumWallet.address, heldAmount / 2n),
                sender,
              ),
            ).rejects.toThrow();
            const afterRejection = await getCurrentFinalizedClient(client);
            expect(
              await afterRejection.query.crosschainTransfer.nextTransferOutNonceBySendingAccountId(sender.address),
            ).toBe(nonce);
            const unchanged = await readAccountCommitment(afterRejection, sender.address);
            expect(unchanged).toEqual(
              expect.objectContaining({
                status: 'ready',
                held: expect.objectContaining({ [asset]: { total: heldAmount, eligible: heldAmount } }),
              }),
            );

            looseAmount = fees.mintingAuthorityTip + minimumBalance + sourceGas * 2n;
            let feeBalance = client.tx.ownership.forceSetBalance(sender.address, looseAmount);
            if (moveToken === MoveToken.ARGN)
              feeBalance = client.tx.balances.forceSetBalance(sender.address, looseAmount);
            await sudoSubmitAndFinalize(client, feeBalance);
          }

          const finalizedClient = await getCurrentFinalizedClient(client);
          const [argonAccount, argonotAccount] = await Promise.all([
            finalizedClient.query.system.account(sender.address),
            finalizedClient.query.ownership.account(sender.address),
          ]);
          let availableAmount = argonAccount.data.free + heldAmount;
          if (moveToken === MoveToken.ARGNOT) availableAmount = argonotAccount.free + heldAmount;
          const quote = await senderTracker.quoteTransferOut({
            amount: availableAmount,
            availableAmount,
            moveToken,
            heldAmount,
            eligibleCommitmentAmount: committed ? heldAmount : undefined,
            sourceWalletType: WalletType.argon,
            ethereumWallet,
          });
          expect(quote.amountToTransfer).toBeGreaterThan(0n);
          expect(quote.amountToSpend + minimumBalance).toBeLessThanOrEqual(availableAmount);
          if (committed) {
            expect(quote.amountToTransfer).toBe(heldAmount);
          } else {
            const tipBasisPoints = BigInt(client.consts.crosschainTransfer.transferOutMintingAuthorityTipBasisPoints);
            const aboveMaximum = quote.amountToTransfer + 1n;
            let costAboveMaximum = aboveMaximum + (aboveMaximum * tipBasisPoints) / 10_000n;
            if (moveToken === MoveToken.ARGN) costAboveMaximum += quote.transactionFeeMicrogons;
            expect(costAboveMaximum + minimumBalance).toBeGreaterThan(availableAmount);
          }

          const startingEthereumBalance = await publicClient.readContract({
            address: tokenAddress,
            abi: EvmContracts.argonTokenArtifact.abi,
            functionName: 'balanceOf',
            args: [walletKeys.coreEthereumAddress as Address],
          });
          const transfer = await senderTracker.startMove({
            amount: quote.amountToTransfer,
            amountToSpend: quote.amountToSpend,
            availableAmount,
            availableArgonAmount: argonAccount.data.free,
            moveToken,
            sourceWalletType: WalletType.argon,
            ethereumWallet,
          });
          expect(transfer).toBeDefined();
          await vi.waitFor(async () => {
            const active = senderTracker.getTransfer(transfer!.id);
            if (active?.transferState.error) throw new Error(active.transferState.error);
            const request = await db.crosschainOutboundTransfersTable.get(transfer!.id);
            expect(request?.status).toBe(CrosschainOutboundTransferStatus.RequestFinalizedOnArgon);
            expect(request?.amount).toBe(quote.amountToTransfer);
          }, 120_000);

          const request = (await db.crosschainOutboundTransfersTable.get(transfer!.id))!;
          const requestedClient = await getCurrentFinalizedClient(client);
          const [chainTransfer, remainingArgons, remainingArgonots] = await Promise.all([
            requestedClient.query.crosschainTransfer.transferOutById(request.transferId!),
            requestedClient.query.system.account(sender.address),
            requestedClient.query.ownership.account(sender.address),
          ]);
          expect(chainTransfer?.amount).toBe(quote.amountToTransfer);
          expect(chainTransfer?.mintingAuthorityTip).toBe(quote.mintingAuthorityTip);
          expect(remainingArgons.data.free).toBeGreaterThanOrEqual(client.consts.balances.existentialDeposit);
          const transactions = await db.transactionsTable.fetchByAccountAddress(sender.address);
          const requestTx = transactions.find(tx => tx.id === request.argonRequestTransactionId)!;
          expect(requestTx.txFeePlusTip).toBeDefined();
          let looseSpent = quote.amountToSpend;
          if (committed) {
            looseSpent = quote.mintingAuthorityTip;
            if (moveToken === MoveToken.ARGN) looseSpent += requestTx.txFeePlusTip!;
            const remaining = await readAccountCommitment(requestedClient, sender.address);
            const expectedHeld = heldAmount - quote.amountToTransfer;
            expect(remaining).toEqual(
              expect.objectContaining({
                status: 'ready',
                held: expect.objectContaining({ [asset]: expect.objectContaining({ total: expectedHeld }) }),
              }),
            );
            const pallet =
              moveToken === MoveToken.ARGN ? requestedClient.query.balances : requestedClient.query.ownership;
            expect(
              (await pallet.holds(sender.address))
                .filter(hold => hold.id.type === 'CrosschainTransfer')
                .map(hold => hold.amount),
            ).toEqual([quote.mintingAuthorityTip]);
          } else if (moveToken === MoveToken.ARGN) {
            looseSpent = quote.amountToTransfer + quote.mintingAuthorityTip + requestTx.txFeePlusTip!;
          }
          if (moveToken === MoveToken.ARGN) {
            expect(remainingArgons.data.free).toBe(argonAccount.data.free - looseSpent);
            expect(remainingArgonots.free).toBe(argonotAccount.free);
          } else {
            expect(remainingArgonots.free).toBe(argonotAccount.free - looseSpent);
            expect(remainingArgonots.free).toBeGreaterThanOrEqual(minimumBalance);
            expect(remainingArgons.data.free).toBe(argonAccount.data.free - requestTx.txFeePlusTip!);
          }

          await mintingAuthorities.refresh(requestedClient);
          expect(
            mintingAuthorities.data.pendingMintingAuthorizations.find(
              authorization => authorization.transferId === request.transferId,
            )?.moveToken,
          ).toBe(moveToken);
          const authorization = await mintingAuthorities.authorize();
          await authorization.waitForPostProcessing;
          await vi.waitFor(async () => {
            const active = senderTracker.getTransfer(transfer!.id);
            if (active?.transferState.error) throw new Error(active.transferState.error);
            const completed = await db.crosschainOutboundTransfersTable.get(transfer!.id);
            expect(completed?.status).toBe(CrosschainOutboundTransferStatus.TransferFinalizedOnTargetChain);
            expect(completed?.finalizeRequestJson?.amount).toBe(quote.amountToTransfer);
            expect(active?.transferState.isComplete).toBe(true);
            expect(active?.transferState.progress.overallProgressPct).toBe(100);
          }, 120_000);
          const finalEthereumBalance = await publicClient.readContract({
            address: tokenAddress,
            abi: EvmContracts.argonTokenArtifact.abi,
            functionName: 'balanceOf',
            args: [walletKeys.coreEthereumAddress as Address],
          });
          expect(finalEthereumBalance).toBe(
            (startingEthereumBalance as bigint) +
              quote.amountToTransfer * EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE,
          );
        } finally {
          senderTracker.shutdown();
        }
      }
    },
    420_000,
  );
});

async function waitForMinedExecutionReceipt(ethereum: TestEthereum, hash: Hex) {
  while (true) {
    const receipt = await waitForExecutionReceipt(ethereum, hash);
    if (receipt.blockNumber !== null) {
      return receipt;
    }

    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

function createEthereumPublicClient(chain: ReturnType<typeof defineChain>, executionRpcUrl: string) {
  return createPublicClient({
    chain,
    transport: http(executionRpcUrl),
  });
}

function createEthereumWalletClient(
  account: PrivateKeyAccount,
  chain: ReturnType<typeof defineChain>,
  executionRpcUrl: string,
) {
  return createWalletClient({
    account,
    chain,
    transport: http(executionRpcUrl),
  });
}
