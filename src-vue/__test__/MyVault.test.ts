import BitcoinMempool from '../lib/BitcoinMempool.ts';
import { VaultsTable } from '../lib/db/VaultsTable.ts';
import { EarningsCollect } from '../lib/EarningsCollect.ts';
import { GlobalCouncil } from '../lib/GlobalCouncil.ts';
import { AccountCommitmentCollect } from '../lib/txs/AccountCommitment.collect.ts';
import { SetAccountCommitment } from '../lib/txs/AccountCommitment.set.ts';
import { SyncStateKeys } from '../lib/db/SyncStateTable.ts';
import { Db } from '../lib/Db.ts';
import { createTestDb } from './helpers/db.ts';
import { describe, expect, it, vi } from 'vitest';
import * as AppsCore from '@argonprotocol/apps-core';
import { type MiningFrames, TxSigner, Vault, targetVaultDelegateBalance } from '@argonprotocol/apps-core';
import { computed, reactive, shallowReactive } from 'vue';
import { VaultFinancials } from '../lib/financials/MyVault.ts';
import { FinancialPositionBook } from '../lib/financials/index.ts';
import { WalletsForArgon, type IArgonAccountBalance } from '../lib/WalletsForArgon.ts';
import { WalletForArgon } from '../lib/WalletForArgon.ts';
import { MyVault, type IVaultIncreaseAllocationMetadata } from '../lib/MyVault.ts';
import { Vaults as AppVaults } from '../lib/Vaults.ts';
import BitcoinLocks from '../lib/BitcoinLocks.ts';
import { ArgonBonds } from '../lib/ArgonBonds.ts';
import { TransactionInfo } from '../lib/TransactionInfo.ts';
import {
  TransactionTracker as AppsCoreTracker,
  TxAttemptState,
  type TransactionTracker,
} from '../lib/TransactionTracker.ts';
import * as mainchainStore from '../stores/mainchain.ts';
import { ExtrinsicType, TransactionStatus, type ITransactionRecord } from '../lib/db/TransactionsTable.ts';
import {
  TransactionHistoryStatus,
  type ITransactionStatusHistoryRecord,
} from '../lib/db/TransactionStatusHistoryTable.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { bigintCodec, numberCodec, optionCodec } from '../../core/__test__/helpers/codecs.ts';
import {
  getOfflineRegistry,
  type ApiDecoration,
  type ArgonPrimitivesVault,
  type SubmittableExtrinsic,
  type ArgonPrimitivesVaultVaultTerms,
  u8aToHex,
  hexToU8a,
} from '@argonprotocol/mainchain';
import { getBundledMetadata, runtimeClient, toPlain } from '@argonprotocol/runtime-client';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { decorateConstants, decorateExtrinsics } from '@polkadot/types/metadata/decorate';
import BigNumber from 'bignumber.js';
import { createCurrentLock, createStore, historyEvent } from './helpers/bitcoin.ts';
import { BitcoinNetwork, CosignScript, HDKey, Transaction, bip39, getBip32Version } from '@argonprotocol/bitcoin';
import { BitcoinSigner } from '../lib/BitcoinSigner.ts';
import { createDeferred } from '../../core/src/Deferred.ts';
import type { IBitcoinLockCosignMetadata } from '../lib/txs/BitcoinLock.cosign.ts';
import { BitcoinReleaseKind, BitcoinReleaseStatus } from '../interfaces/IBitcoinReleaseRecord.ts';
import { BitcoinLockStatus } from '../interfaces/IBitcoinLockRecord.ts';
import { BitcoinUtxoSpendStatus, BitcoinUtxoStatus } from '../interfaces/IBitcoinUtxoRecord.ts';
import { WalletKeys } from '../lib/WalletKeys.ts';
import { WalletSecrets } from '../lib/WalletSecrets.ts';
import { Config } from '../lib/Config.ts';
import { ServerType } from '../interfaces/IConfig.ts';
import { signatureVerify, sha256AsU8a } from '@polkadot/util-crypto';
import { VaultCollect } from '../lib/txs/Earnings.collect.ts';
import type { IVaultCollectMetadata } from '../lib/VaultCollectBuilder.ts';
import { BitcoinOrphanRelease } from '../lib/txs/BitcoinOrphan.release.ts';
import { LinkFeeWallets, type FeeWalletLinkMetadata } from '../lib/txs/AccountSecurity.linkFeeWallets.ts';
import { ensureOperationalAccountRegistered } from '../lib/OperationalAccount.ts';
import { buildWalletActivity } from '../lib/WalletActivity.ts';
import { decodeWalletActivity } from '../lib/TransactionDetails.ts';

const feeWalletLink = { load: async () => undefined, ensure: async () => undefined } as unknown as LinkFeeWallets;

it.each(['success', 'endpoint rejected'] as const)(
  'publishes bootstrap during vault creation using the unlocked session (%s)',
  async outcome => {
    const db = await createTestDb();
    const config = new Config(Promise.resolve(db));
    await config.load();
    config.isServerInstalled = true;
    config.serverDetails = {
      ...config.serverDetails,
      type: ServerType.CustomServer,
      ipAddress: '203.0.113.10',
      sshUser: 'argon',
      sshPort: 22,
    };
    const mnemonic = 'test test test test test test test test test test test junk';
    const walletKeys = new WalletKeys(
      WalletKeys.deriveIdentity(mnemonic),
      new WalletSecrets({ encryptedMnemonic: 'synthetic-ciphertext' }),
    );
    walletKeys.initializeSession(mnemonic);
    const submitted: ExtrinsicType[] = [];
    const retained: TxSigner[] = [];
    const message = new TextEncoder().encode('synthetic vault setup');
    const submitAndWatch = vi.fn(async (args: Parameters<TransactionTracker['submitAndWatch']>[0]) => {
      if (!(args.txSigner instanceof TxSigner)) throw new Error('Expected a wallet signer');
      expect(signatureVerify(message, args.txSigner.sign(message), walletKeys.defaultArgonAddress).isValid).toBe(true);
      submitted.push(args.extrinsicType);
      retained.push(args.txSigner);
      return new TransactionInfo({
        tx: createTxInfo({ id: submitted.length, extrinsicType: args.extrinsicType, metadataJson: args.metadata }).tx,
        txResult: {
          waitForFinalizedBlock:
            args.extrinsicType === ExtrinsicType.VaultCreate
              ? new Promise(() => undefined)
              : Promise.resolve(new Uint8Array([1])),
          extrinsicError:
            outcome === 'endpoint rejected' && args.extrinsicType === ExtrinsicType.BootstrapPublishEndpoint
              ? new Error('Synthetic endpoint rejection')
              : undefined,
        } as AppsCore.TxResult,
      });
    });
    const { myVault, globalCouncil } = createVault({ db, walletKeys, submitAndWatch });
    Object.assign(globalCouncil, { buildRegisterCouncilSignerTx: async () => undefined });
    const client = {
      registry: getOfflineRegistry(),
      query: {
        bitcoinUtxos: { bitcoinNetwork: async () => ({ type: 'Regtest' }) },
        system: { account: async () => ({ data: { free: targetVaultDelegateBalance } }) },
        bootstrap: {
          encryptedRecoveryPayloadByPubkey: async () => null,
          encryptedEndpointByPubkey: async () => null,
          endpointOwnerByPubkey: async () => null,
        },
      },
      tx: {
        vaults: { create: () => ({ kind: 'vault-create' }) },
        bootstrap: { setRecoveryPayload: () => ({ kind: 'recovery' }), setEndpoint: () => ({ kind: 'endpoint' }) },
      },
    };
    const mainchain = vi
      .spyOn(mainchainStore, 'getMainchainClient')
      .mockResolvedValue(client as unknown as AppsCore.ArgonClient);
    try {
      const creation = myVault.createNew({ config, vaultSetup: config.vaultSetup, masterXpubPath: "m/84'/0'/0'" });
      if (outcome === 'endpoint rejected') {
        await expect(creation).rejects.toThrow('Synthetic endpoint rejection');
        expect(submitted).toEqual([ExtrinsicType.BootstrapPublishRecovery, ExtrinsicType.BootstrapPublishEndpoint]);
        expect(config.serverDetails.bootstrapEndpointSequence).toBeUndefined();
      } else {
        await creation;
        expect(submitted).toEqual([
          ExtrinsicType.BootstrapPublishRecovery,
          ExtrinsicType.BootstrapPublishEndpoint,
          ExtrinsicType.VaultCreate,
        ]);
        expect(config.serverDetails.bootstrapEndpointSequence).toBe(1);
        expect((await db.configTable.fetchAllAsObject()).serverDetails).toContain('"bootstrapEndpointSequence": 1');
      }
    } finally {
      mainchain.mockRestore();
      await db.close();
    }
  },
);

it('publishes coherent upstream amounts, retains valid data on failure, and rejects older snapshots', async () => {
  const registry = getOfflineRegistry();
  const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
  const consts = decorateConstants(registry, metadata.asLatest, metadata.version);
  const { myVault, blockWatch } = createVault();
  myVault.data = shallowReactive(myVault.data);
  const visibleTarget = computed(() => myVault.data.upstreamContribution?.targetMicrogons);
  const visibleRequired = computed(() => myVault.data.upstreamContribution?.requiredMicrogons);
  const visibleContributed = computed(() => myVault.data.upstreamContribution?.contributedMicrogons);
  const visibleBuckets = computed(() => {
    const contribution = myVault.data.upstreamContribution;
    return contribution && [contribution.vaultId, contribution.bondMicrogons, contribution.bitcoinMicrogons];
  });
  const owner = registry.createType('AccountId32', new Uint8Array(32).fill(1)).toString();
  const upstreamOwner = registry.createType('AccountId32', new Uint8Array(32).fill(2)).toString();
  function snapshot({
    blockNumber,
    bitcoinFunded = 2_000_000_000n,
    fail = false,
    wait,
  }: {
    blockNumber: number;
    bitcoinFunded?: bigint;
    fail?: boolean;
    wait?: Promise<void>;
  }) {
    return runtimeClient({
      consts,
      queryMulti: async (calls: Parameters<ApiDecoration<'promise'>['queryMulti']>[0]) =>
        Promise.all(calls.map(call => (Array.isArray(call) ? call[0](...call.slice(1)) : call()))),
      query: {
        system: { number: async () => registry.createType('u32', blockNumber) },
        operationalAccounts: {
          operationalAccountBySubAccount: async () => registry.createType('Option<AccountId32>', owner),
          operationalAccounts: async (accountId: string) =>
            registry.createType('Option<PalletOperationalAccountsOperationalAccount>', {
              upstreamAccount: accountId === owner ? upstreamOwner : null,
              vaultAccount: accountId === owner ? myVault.walletKeys.vaultingAddress : new Uint8Array(32).fill(0x22),
            }),
        },
        treasuryPositions: {
          positionsByAccount: async () => {
            await wait;
            if (fail) throw new Error('synthetic upstream RPC unavailable');
            return registry.createType('Option<PalletTreasuryPositionsPosition>', {
              upstream: {
                vaultId: 4,
                bitcoinSecuritization: bitcoinFunded,
                bitcoinAllocatedSecuritization: 5_000_000_000n,
                bondPrincipal: 1_000_000_000n,
              },
            });
          },
        },
        treasury: {
          upstreamParticipationFactor: async () => registry.createType('Percent', 5),
          bondLotsByVault: async () => registry.createType('PalletTreasuryVaultBondState'),
        },
        vaults: {
          vaultIdByOperator: async () => registry.createType('Option<u32>', 4),
          vaultsById: async () =>
            registry.createType('Option<ArgonPrimitivesVault>', { securitization: 20_000_000_000n }),
        },
        ticks: {
          currentTick: async () => registry.createType('u64', 100),
          genesisTicker: async () => registry.createType('ArgonPrimitivesTickTicker', { tickDurationMillis: 1000 }),
        },
        bitcoinUtxos: {
          confirmedBitcoinBlockTip: async () =>
            registry.createType('Option<ArgonPrimitivesBitcoinBitcoinBlock>', { blockHeight: 1000 }),
        },
      },
    }) as unknown as AppsCore.ArgonCurrentQueryClient;
  }
  blockWatch.getLatestFinalizedSnapshot.mockResolvedValue({
    block: { blockNumber: 10, blockHash: '0x10' },
    api: snapshot({ blockNumber: 10, fail: true }),
  });
  expect(visibleTarget.value).toBeUndefined();
  expect(visibleRequired.value).toBeUndefined();
  await expect(myVault.refreshUpstreamContribution()).rejects.toThrow('synthetic upstream RPC unavailable');
  expect(visibleRequired.value).toBeUndefined();

  blockWatch.getLatestFinalizedSnapshot.mockResolvedValue({
    block: { blockNumber: 10, blockHash: '0x10' },
    api: snapshot({ blockNumber: 10 }),
  });
  await myVault.refreshUpstreamContribution();
  expect(visibleTarget.value).toBe(10_000_000_000n);
  expect(visibleRequired.value).toBe(10_000_000_000n);
  expect(visibleContributed.value).toBe(3_000_000_000n);
  expect(visibleBuckets.value).toEqual([4, 1_000_000_000n, 2_000_000_000n]);
  const lastKnown = myVault.data.upstreamContribution;
  await expect(myVault.refreshUpstreamContribution(snapshot({ blockNumber: 11, fail: true }))).rejects.toThrow(
    'synthetic upstream RPC unavailable',
  );
  expect(myVault.data.upstreamContribution).toBe(lastKnown);
  expect(visibleBuckets.value).toEqual([4, 1_000_000_000n, 2_000_000_000n]);
  expect(visibleTarget.value).toBe(10_000_000_000n);

  let release!: () => void;
  const wait = new Promise<void>(resolve => {
    release = resolve;
  });
  const older = myVault.refreshUpstreamContribution(snapshot({ blockNumber: 10, wait }));
  await myVault.refreshUpstreamContribution(snapshot({ blockNumber: 12, bitcoinFunded: 4_000_000_000n }));
  release();
  await older;
  expect(visibleContributed.value).toBe(5_000_000_000n);
  expect(visibleBuckets.value).toEqual([4, 1_000_000_000n, 4_000_000_000n]);
  await myVault.refreshUpstreamContribution(snapshot({ blockNumber: 9 }));
  expect(visibleContributed.value).toBe(5_000_000_000n);
  expect(visibleBuckets.value).toEqual([4, 1_000_000_000n, 4_000_000_000n]);
});

type IMyVaultTestTarget = {
  buildPendingOrphanCosignTxs(args: {
    finalizedClient: unknown;
    submitClient: unknown;
    vaultId: number;
  }): Promise<Array<{ tx: unknown; metadata: unknown }>>;
  recordPendingCosignUtxos(rawLockIds: Iterable<unknown>, updateSeq: number): Promise<void>;
  updateCollectDeadlines(): void;
  trackTxResultFee(txResult: unknown): Promise<void>;
  recordFee(txResult: { finalFee?: bigint; finalFeeTip?: bigint }): void;
  onVaultCreated(txInfo: TransactionInfo<{ masterXpubPath: string }>): Promise<Vault>;
  onIncreaseVaultSecuritization(txInfo: TransactionInfo<IVaultIncreaseAllocationMetadata>): Promise<void>;
};

it.each([false, true])('updates Bitcoin fees with current runtime terms (pending: %s)', async pending => {
  const registry = getOfflineRegistry();
  const rawVault = registry.createType<ArgonPrimitivesVault>('ArgonPrimitivesVault', {
    terms: {
      bitcoinBaseFee: 1_000_000n,
      bitcoinAnnualPercentRate: 20_000_000_000_000_000n,
    },
    pendingTerms: pending
      ? [
          100,
          {
            bitcoinBaseFee: 2_000_000n,
            bitcoinAnnualPercentRate: 30_000_000_000_000_000n,
          },
        ]
      : null,
  });
  const info = new TransactionInfo({
    tx: createTxInfo({ extrinsicType: ExtrinsicType.VaultModifySettings }).tx,
    txResult: { waitForFinalizedBlock: new Promise<Uint8Array>(() => undefined) } as AppsCore.TxResult,
  });
  const submitAndWatch = vi.fn(async (_args: Parameters<TransactionTracker['submitAndWatch']>[0]) => info);
  const { myVault } = createVault({ submitAndWatch });
  myVault.data.createdVault = new Vault(7, toPlain(rawVault) as ConstructorParameters<typeof Vault>[1], 1_000);
  const client = {
    registry,
    tx: { vaults: { modifyTerms: (_id: number, terms: ArgonPrimitivesVaultVaultTerms) => terms } },
  };
  const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
  try {
    // Matching the scheduled terms should not send another command.
    await myVault.updateSettings({
      terms: myVault.createdVault!.pendingTerms?.[1] ?? myVault.createdVault!.terms,
      txProgressCallback: () => undefined,
    });
    expect(submitAndWatch).not.toHaveBeenCalled();

    await myVault.updateSettings({
      terms: { bitcoinBaseFee: 3_000_000n, bitcoinAnnualPercentRate: BigNumber(0.045) },
      txProgressCallback: () => undefined,
    });
    const submitted = submitAndWatch.mock.calls[0][0];
    const decoded = registry.createType<ArgonPrimitivesVaultVaultTerms>(
      'ArgonPrimitivesVaultVaultTerms',
      submitted.tx.toU8a(),
    );
    expect(decoded.bitcoinBaseFee.toBigInt()).toBe(3_000_000n);
    expect(decoded.bitcoinAnnualPercentRate.toBigInt()).toBe(45_000_000_000_000_000n);
    expect('treasuryProfitSharing' in decoded).toBe(false);
  } finally {
    getMainchainClient.mockRestore();
  }
});

describe('MyVault crosschain queue history', () => {
  it('returns approval work without mixing in registration or personal transfer transactions', () => {
    const authorize = createTxInfo({ extrinsicType: ExtrinsicType.CrosschainTransferAuthorize });
    const councilApproval = createTxInfo({ extrinsicType: ExtrinsicType.CrosschainTransferApproveCouncil });
    const collectedCouncilApproval = createTxInfo({
      extrinsicType: ExtrinsicType.VaultCollect,
      metadataJson: { actionType: 'approveCouncil', councilApprovalCount: 2 },
    });
    const registration = createTxInfo({ extrinsicType: ExtrinsicType.CrosschainTransferRegisterMintingAuthority });
    const personalTransfer = createTxInfo({ extrinsicType: ExtrinsicType.CrosschainTransferTransferOut });
    const { myVault } = createVault({
      txInfos: [authorize, councilApproval, collectedCouncilApproval, registration, personalTransfer],
    });

    expect(myVault.getCrosschainQueueTxInfos()).toEqual([authorize, councilApproval, collectedCouncilApproval]);
  });
});

describe('MyVault cosign recovery', () => {
  it('cosigns its own wallet release and advances the saved Bitcoin release after finalization', async () => {
    const db = await createTestDb();
    const pendingLock = await db.bitcoinLocksTable.insertPending({
      uuid: 'own-release',
      status: BitcoinLockStatus.LockPendingFunding,
      securitizedSatoshis: 1_000n,
      cosignVersion: 'v1',
      network: 'regtest',
      hdPath: "m/84'/1'/0'/0/1",
      vaultId: 7,
    });
    const walletKeys = createMockWalletKeys();
    await db.execute(
      'UPDATE BitcoinLocks SET lockId = ?, status = ?, fundedSatoshis = ?, ownerAccount = ? WHERE uuid = ?',
      [11, BitcoinLockStatus.LockFunded, 1_000n, walletKeys.liquidLockingAddress, pendingLock.uuid],
    );
    const input = await db.bitcoinUtxosTable.insert({
      lockId: 11,
      txid: '1'.repeat(64),
      vout: 0,
      satoshis: 1_000n,
      network: 'regtest',
      status: BitcoinUtxoStatus.FundingUtxo,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt: new Date('2026-01-01T00:00:00Z'),
      firstSeenBitcoinHeight: 100,
    });
    await db.execute('UPDATE BitcoinLocks SET fundingUtxoIds = ? WHERE uuid = ?', [[input.id], pendingLock.uuid]);
    const lock = (await db.bitcoinLocksTable.getByLockId(11))!;

    let finalizeCosign!: (blockHash: Uint8Array) => void;
    const cosignTx = new TransactionInfo({
      tx: createTxInfo({
        extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
        metadataJson: { lockId: 11, releaseNumber: 1 },
      }).tx,
      txResult: {
        waitForFinalizedBlock: new Promise<Uint8Array>(resolve => (finalizeCosign = resolve)),
        blockNumber: 110,
        events: [
          {
            section: 'bitcoinLocks',
            method: 'BitcoinUtxoCosigned',
            data: { lockId: 11, releaseNumber: 1, signatures: [new Uint8Array([1])] },
          },
        ],
      } as unknown as AppsCore.TxResult,
    });
    const { myVault, submitAndWatch } = createVault({
      db,
      walletKeys,
      submitAndWatch: vi.fn().mockResolvedValue(cosignTx),
    });
    myVault.data.metadata = { id: 7 } as any;
    myVault.data.createdVault = createTestVault({
      vaultId: 7,
      operatorAccountId: myVault.walletKeys.vaultingAddress,
      delegateAccountId: null,
    });

    myVault.bitcoinLocks.data.locksByLockId[11] = lock;
    myVault.bitcoinLocks.utxoTracking.load([input]);
    const release = await myVault.bitcoinLocks.releases.createLockRelease(lock, {
      id: 'lock:11:1',
      kind: BitcoinReleaseKind.Lock,
      lockId: 11,
      sendId: 'send-1',
      releaseNumber: 1,
      status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
      inputUtxoIds: [input.id],
      toScriptPubkey: '0x0014abcd',
      bitcoinNetworkFee: 10n,
      destinationSatoshis: 990n,
      changeSatoshis: 0n,
      vaultSignatures: [],
      bitcoinLastConfirmationCheckAt: new Date(),
    });
    await myVault.bitcoinLocks.releases.recordArgonRequest(release, { requestedReleaseAtTick: 100 });
    myVault.data.pendingCosignLocksById.set(11, { targetValue: 1_000n, releaseNumber: 1 });

    const findCosignatures = vi.spyOn(AppsCore.BitcoinLock, 'findVaultCosignatures').mockResolvedValue(undefined);
    const getReleaseRequest = vi.spyOn(AppsCore.BitcoinLock, 'getReleaseRequest').mockResolvedValue({
      lockId: 11,
      vaultId: 7,
      releaseNumber: 1,
      cosignDueFrame: 110,
      expectedTransactionId: `0x${'a'.repeat(64)}`,
      securitizationAtRisk: 1_000n,
      toScriptPubkey: release.toScriptPubkey,
      bitcoinNetworkFee: release.bitcoinNetworkFee,
      destinationSatoshis: release.destinationSatoshis,
      changeSatoshis: release.changeSatoshis,
    });
    const createSignatures = vi.spyOn(myVault, 'createVaultSignatureHexesForRelease').mockResolvedValue(['0x01']);
    const cosignRelease = vi.fn((lockId: number, signatures: string[]) => ({ lockId, signatures }));
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({
      tx: { bitcoinLocks: { cosignRelease } },
    } as any);
    const canAfford = vi.spyOn(AppsCore.TxSubmitter.prototype, 'canAfford').mockResolvedValue({
      availableBalance: 1_000n,
      canAfford: true,
      txFee: 1n,
    });

    try {
      expect(myVault.collectBuilder.getNotice()?.signatureCount).toBe(1);
      expect(myVault.bitcoinLocks.getLockUnlockReleaseState(lock).isWaitingForVaultCosign).toBe(true);

      lock.vaultId = 8;
      await myVault.bitcoinLocks.releases.syncLockVaultCosign(lock);
      expect(submitAndWatch).not.toHaveBeenCalled();

      lock.vaultId = 7;
      await myVault.bitcoinLocks.releases.syncLockVaultCosign(lock);
      expect(submitAndWatch).toHaveBeenCalledWith(
        expect.objectContaining({
          extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
          metadata: { lockId: 11, releaseNumber: 1 },
          tx: { lockId: 11, signatures: ['0x01'] },
        }),
      );
      expect(myVault.collectBuilder.getNotice()?.signatureCount ?? 0).toBe(0);

      finalizeCosign(new Uint8Array([1]));
      await cosignTx.waitForPostProcessing;
      expect(await db.bitcoinReleasesTable.getById(release.id)).toMatchObject({
        status: BitcoinReleaseStatus.ReadyForBitcoinBroadcast,
        vaultSignatures: [new Uint8Array([1])],
        cosignBlockNumber: 110,
      });
      expect(myVault.bitcoinLocks.getLockUnlockReleaseState(lock)).toMatchObject({
        isWaitingForVaultCosign: false,
        hasCosign: true,
      });
    } finally {
      findCosignatures.mockRestore();
      getReleaseRequest.mockRestore();
      createSignatures.mockRestore();
      getMainchainClient.mockRestore();
      canAfford.mockRestore();
    }
  });

  it('shows blocked mailbox requests without counting them as ready to sign', () => {
    const { myVault } = createVault();
    const request: AppsCore.IBitcoinCooperativeReleaseRequest = {
      version: 1,
      releaseId: 'ready-return',
      ownerAccount: 'synthetic-owner',
      vaultId: 7,
      lockId: 42,
      createdAtArgonBlock: 123,
      utxoRef: { txid: `0x${'42'.repeat(32)}`, outputIndex: 0 },
      satoshis: 1_000n,
      toScriptPubkey: `0x0014${'12'.repeat(20)}`,
      destinationSatoshis: 900n,
      changeSatoshis: 0n,
      bitcoinNetworkFee: 100n,
      feeRatePerSatVb: 1n,
      expectedTransactionId: `0x${'24'.repeat(32)}`,
      requestSignature: `0x${'11'.repeat(65)}`,
    };
    const cooperative = myVault.bitcoinLocks.cooperativeReleases;
    cooperative.data.requests = ['ready-return', 'waiting-return'].map(releaseId => ({
      request: { ...request, releaseId },
      createdAt: new Date('2026-10-06T12:00:00Z'),
      updatedAt: new Date('2026-10-06T12:00:00Z'),
    }));
    cooperative.data.requests[1].verificationError = 'Argon is still checking this deposit.';

    expect(myVault.collectBuilder.getBitcoinSigningRequests().map(entry => entry.mailbox?.request.releaseId)).toEqual([
      'ready-return',
      'waiting-return',
    ]);
    expect(myVault.collectBuilder.getBitcoinSigningRequests()[1].mailbox?.verificationError).toBe(
      'Argon is still checking this deposit.',
    );
    expect(myVault.collectBuilder.getNotice()?.signatureCount).toBe(1);
    expect(cooperative.data.requests).toHaveLength(2);

    delete cooperative.data.requests[1].verificationError;
    expect(myVault.collectBuilder.getBitcoinSigningRequests().map(entry => entry.mailbox?.request.releaseId)).toEqual([
      'ready-return',
      'waiting-return',
    ]);
    expect(myVault.collectBuilder.getNotice()?.signatureCount).toBe(2);
  });

  it.each([161, 162])(
    'shows full collateral released on runtime %s without freeing collateral for partial or unattached returns',
    async spec => {
      const { myVault } = createVault();
      const registry = spec === 162 ? getOfflineRegistry() : new TypeRegistry();
      if (spec !== 162) {
        registry.setMetadata(
          new Metadata(registry, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith(`-${spec}`))![1]),
        );
      }
      const basis = { satoshis: 10_000n, microgonsAtTargetPerBtc: 1_000_000n, tick: 12 };
      const record = registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
        vaultId: 7,
        ownerAccount: new Uint8Array(32).fill(17),
        fundedSatoshis: 5_000n,
        securitizationBasis: basis,
        cosignerGuarantee: { basis, guaranteedMicrogons: 2_001n, fundHoldExtensions: {} },
        fundingUtxos: new Map([[{ txid: `0x${'33'.repeat(32)}`, outputIndex: 0 }, 5_000n]]),
      });
      const client = runtimeClient({
        registry,
        query: { bitcoinLocks: { locksById: async () => record } },
      }) as unknown as AppsCore.ArgonCurrentQueryClient;
      const lock = (await AppsCore.BitcoinLock.get(client, 11))!;
      const releaseRequest: AppsCore.IReleaseRequestDetails = {
        lockId: lock.lockId,
        vaultId: lock.vaultId,
        releaseNumber: 1,
        cosignDueFrame: 100,
        expectedTransactionId: `0x${'24'.repeat(32)}`,
        toScriptPubkey: `0x0014${'12'.repeat(20)}`,
        bitcoinNetworkFee: 100n,
        destinationSatoshis: 4_900n,
        changeSatoshis: 0n,
        securitizationAtRisk: 2_001n,
      };
      myVault.data.pendingCosignLocksById.set(lock.lockId, {
        lock,
        releaseNumber: 1,
        releaseRequest,
        targetValue: lock.securitizationCoverageMicrogons,
      });
      myVault.data.pendingOrphanCosignRequests = [
        {
          ownerAccount: lock.ownerAccount,
          utxoRef: { txid: `0x${'35'.repeat(32)}`, outputIndex: 0 },
          orphan: {
            vaultId: lock.vaultId,
            lockId: lock.lockId,
            satoshis: 1_000n,
            recordedArgonBlockNumber: 120,
            cosignRequest: {
              bitcoinNetworkFee: 100n,
              toScriptPubkey: new Uint8Array([0, 20, ...new Array(20).fill(2)]),
              createdAtArgonBlockNumber: 121,
            },
          },
        },
      ];

      const [fullReturn, unattachedReturn] = myVault.collectBuilder.getBitcoinSigningRequests();
      expect(lock.securitizationCoverageMicrogons).toBe(1_000n);
      expect(fullReturn.securitizationReleased).toBe(2_001n);
      expect(unattachedReturn.securitizationReleased).toBeUndefined();

      releaseRequest.destinationSatoshis = 2_400n;
      releaseRequest.changeSatoshis = 2_500n;
      expect(myVault.collectBuilder.getBitcoinSigningRequests()[0].securitizationReleased).toBeUndefined();
    },
  );

  it('creates one ordered vault signature for every funding output in a lock release', async () => {
    const { myVault } = createVault();
    const fundingUtxos = [
      { utxoRef: { txid: '1'.repeat(64), vout: 0 }, satoshis: 4_000n },
      { utxoRef: { txid: '2'.repeat(64), vout: 2 }, satoshis: 6_000n },
    ];
    const lock = createCurrentLock({ lockId: 7, fundedSatoshis: 10_000n, fundingUtxos });
    const signatures = [new Uint8Array([1]), new Uint8Array([2])];
    const psbt = { kind: 'unsigned' };
    const signedPsbt = {
      getInput: (index: number) => ({ partialSig: [[new Uint8Array([0]), signatures[index]]] }),
    };
    const getFinalizedClient = vi.spyOn(mainchainStore, 'getFinalizedClient').mockResolvedValue({} as any);
    const getLock = vi.spyOn(AppsCore.BitcoinLock, 'get').mockResolvedValue(lock as AppsCore.BitcoinLock);
    const getReleaseRequest = vi.spyOn(AppsCore.BitcoinLock, 'getReleaseRequest').mockResolvedValue({
      lockId: 7,
      vaultId: 3,
      releaseNumber: 2,
      toScriptPubkey: '0014abc123',
      bitcoinNetworkFee: 10n,
      destinationSatoshis: 9_990n,
      changeSatoshis: 0n,
      cosignDueFrame: 100,
      expectedTransactionId: '0xexpected',
      securitizationAtRisk: 1_000n,
    });
    const getBitcoinNetwork = vi.spyOn(myVault, 'getBitcoinNetwork').mockResolvedValue(BitcoinNetwork.Regtest);
    const getVaultBitcoinSigner = vi
      .spyOn(myVault as any, 'getVaultBitcoinSigner')
      .mockResolvedValue(new BitcoinSigner(HDKey.fromMasterSeed(new Uint8Array(32).fill(1)), BitcoinNetwork.Regtest));
    const getCosignPsbt = vi.spyOn(CosignScript.prototype, 'getCosignPsbt').mockReturnValue(psbt as any);
    const vaultCosignPsbt = vi.spyOn(CosignScript.prototype, 'vaultCosignPsbt').mockReturnValue(signedPsbt as any);

    try {
      await expect(
        myVault.createVaultSignatureHexesForRelease({
          lockId: 7,
          releaseNumber: 2,
        }),
      ).resolves.toEqual(['0x01', '0x02']);
      expect(getCosignPsbt).toHaveBeenCalledWith({
        utxos: fundingUtxos,
        releaseRequest: {
          toScriptPubkey: '0014abc123',
          bitcoinNetworkFee: 10n,
          destinationSatoshis: 9_990n,
          changeSatoshis: 0n,
        },
      });
    } finally {
      getFinalizedClient.mockRestore();
      getLock.mockRestore();
      getReleaseRequest.mockRestore();
      getBitcoinNetwork.mockRestore();
      getVaultBitcoinSigner.mockRestore();
      getCosignPsbt.mockRestore();
      vaultCosignPsbt.mockRestore();
    }
  });

  it('updates collect alert state from finalized data', async () => {
    const unsubscribe = vi.fn();
    const subscribeStorage = vi.fn(async () => unsubscribe);
    const initialRevenue = createDeferred<void>();
    const frameRevenues = vi
      .fn()
      .mockImplementationOnce(async () => {
        await initialRevenue.promise;
        return [{ frameId: 1, uncollectedRevenue: 42n }];
      })
      .mockResolvedValueOnce([{ frameId: 1, uncollectedRevenue: 84n }]);
    const pendingCosigns = vi
      .fn()
      .mockResolvedValueOnce(
        Array.from({ length: 2 }, (_, outputIndex) => ({
          args: [
            7,
            [
              '0x00',
              {
                type: 'Orphan',
                value: { owner: 'SyntheticOrphanOwner', utxoRef: { txid: `0x${'42'.repeat(32)}`, outputIndex } },
              },
            ],
          ],
        })),
      )
      .mockResolvedValueOnce(
        Array.from({ length: 3 }, (_, outputIndex) => ({
          args: [
            7,
            [
              '0x00',
              {
                type: 'Orphan',
                value: { owner: 'SyntheticOrphanOwner', utxoRef: { txid: `0x${'42'.repeat(32)}`, outputIndex } },
              },
            ],
          ],
        })),
      );
    const orphanDetails = [0, 1].map(
      outputIndex =>
        [
          { args: ['SyntheticOrphanOwner', { txid: `0x${'42'.repeat(32)}`, outputIndex }] },
          {
            vaultId: 7,
            lockId: 42,
            satoshis: 1_000n as bigint,
            recordedArgonBlockNumber: 8,
            cosignRequest: {
              toScriptPubkey: new Uint8Array([0, 20, ...new Array(20).fill(1)]),
              bitcoinNetworkFee: 100n,
              createdAtArgonBlockNumber: 8,
            },
          },
        ] as const,
    );
    const requestEvent = {
      section: 'bitcoinLocks',
      method: 'OrphanedUtxoReleaseRequested',
      data: { vaultId: 7 },
    };
    const vaultEvent = { section: 'vaults', method: 'FundsLocked', data: { vaultId: 7 } };
    const blockEvents: { event: unknown }[] = [{ event: requestEvent }];
    const eventMatcher = (method: string) => ({ is: (event: { method?: string }) => event.method === method });
    const unrelatedEvent = eventMatcher('Unrelated');
    const bitcoinEvents = {
      BitcoinLockCreated: eventMatcher('BitcoinLockCreated'),
      BitcoinLockFlexibleChanged: unrelatedEvent,
      BitcoinLockResecuritized: unrelatedEvent,
      BitcoinUtxoCosignRequested: unrelatedEvent,
      BitcoinUtxoCosigned: unrelatedEvent,
      BitcoinCosignPastDue: unrelatedEvent,
      BitcoinLockBurned: unrelatedEvent,
      BitcoinLockTerminated: unrelatedEvent,
      BitcoinSpentAfterRelease: unrelatedEvent,
      OrphanedUtxoReleaseRequested: eventMatcher('OrphanedUtxoReleaseRequested'),
      OrphanedUtxoCosigned: unrelatedEvent,
    };
    const vaultEvents = {
      VaultCollected: unrelatedEvent,
      VaultRevenueUncollected: eventMatcher('VaultRevenueUncollected'),
    };
    const client = {
      clientType: 'pruned',
      query: {
        vaults: {
          vaultsById: subscribeStorage,
          revenuePerFrameByVault: subscribeStorage,
          pendingCosignByVaultId: subscribeStorage,
          lastCollectFrameByVaultId: subscribeStorage,
          argonotSecuritizationByVaultId: subscribeStorage,
        },
      },
      on: vi.fn(),
    };
    const eventClient = {
      events: { bitcoinLocks: bitcoinEvents },
    };
    const finalizedApi = {
      raw: { query: { vaults: {} } },
      consts: { vaults: { securitizationExitNoticeBlocks: 52_560 } },
      events: { bitcoinLocks: bitcoinEvents, vaults: vaultEvents },
      query: {
        ticks: { genesisTicker: async () => ({ tickDurationMillis: 1_000 }) },
        vaults: {
          vaultsById: vi.fn(async () => getOfflineRegistry().createType<ArgonPrimitivesVault>('ArgonPrimitivesVault')),
          argonotSecuritizationByVaultId: vi.fn(async (): ReturnType<typeof Vault.getArgonotSecuritization> => null),
          revenuePerFrameByVault: frameRevenues,
          pendingCosignsByVault: { keys: pendingCosigns },
        },
        bitcoinLocks: {
          orphanedUtxosByAccount: {
            entries: vi.fn(async () => orphanDetails),
          },
        },
      },
    };
    const clients = {
      get: vi.fn(async () => client),
      events: { on: vi.fn(() => unsubscribe) },
    };
    const getMainchainClients = vi.spyOn(mainchainStore, 'getMainchainClients').mockReturnValue(clients as any);
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(eventClient as any);
    const db = await createTestDb();
    const { myVault, blockWatch, blockWatchEventOn, getBlockEventsWithSpec } = createVault({
      db,
      blockEvents,
      finalizedApi,
    });
    myVault.data.createdVault = { vaultId: 7 } as Vault;
    myVault.data.metadata = { id: 7 } as any;
    vi.spyOn(myVault as unknown as IMyVaultTestTarget, 'updateCollectDeadlines').mockImplementation(() => undefined);
    const refreshExternalLocks = vi.spyOn(myVault, 'refreshExternalLocks').mockResolvedValue(undefined);
    const subscribeVault = vi.spyOn(myVault.vaults, 'subscribeToVault');

    let changingBlocks = 3;
    blockWatch.getApi.mockImplementation(async () => {
      if (changingBlocks > 0) {
        changingBlocks -= 1;
        const blockNumber = blockWatch.bestBlockHeader.blockNumber + 1;
        blockWatch.bestBlockHeader = {
          blockNumber,
          blockHash: `0x${blockNumber.toString(16)}`,
        };
      }
      return finalizedApi;
    });

    Object.assign(myVault.vaults, {
      miningFrames: { getForTick: () => 0, framesById: {} },
      stats: {
        synchedToFrame: 1,
        argonotStakingByFrame: [],
        vaultsById: {
          7: {
            openedTick: 0,
            baseline: { feeRevenue: 0n, bitcoinLocks: 0 },
            changesByFrame: [
              {
                frameId: 1,
                bitcoinFeeRevenue: 42n,
                bitcoinFeeCouponValueUsed: 0n,
                bitcoinLocksCreated: 1,
                securitization: 5n,
                securitizationActivated: 5n,
                treasuryPool: { totalEarnings: 0n, vaultEarnings: 0n, vaultCapital: 0n, externalCapital: 0n },
              },
            ],
          },
        },
      } satisfies AppsCore.IAllVaultStats,
    });
    const initialFinancials = new VaultFinancials(myVault, {
      lastFinalizedCompletedFrameId: 1,
      data: { bondLots: [], bondHistory: [], dailyEarnings: [], isLoaded: true },
    });
    const initialAccount: IArgonAccountBalance = {
      address: myVault.walletKeys.vaultingAddress,
      wallet: new WalletForArgon('operational', myVault.walletKeys.vaultingAddress, Promise.resolve(db)),
      availableMicrogons: 0n,
      availableMicronots: 0n,
      reservedMicrogons: 47n,
      reservedMicronots: 0n,
      microgonHolds: [
        { id: { type: 'Vaults', value: { type: 'EnterVault' } }, amount: 5n },
        { id: { type: 'Vaults', value: { type: 'PendingCollect' } }, amount: 42n },
      ],
      micronotHolds: [],
    };
    const subscription = myVault.subscribe();
    await vi.waitFor(() => expect(frameRevenues).toHaveBeenCalledOnce());
    let earlyPositions: Awaited<ReturnType<VaultFinancials['loadPositions']>> | undefined;
    const initialPositions = initialFinancials
      .loadPositions({ account: initialAccount, liveArgonotRateMicrogons: 0n })
      .then(positions => {
        earlyPositions = positions;
        return positions;
      });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(earlyPositions).toBeUndefined();
    initialRevenue.resolve();
    await subscription;
    const initialVaultPosition = (await initialPositions).find(position => position.kind === 'vault');
    expect(initialVaultPosition?.frameEarnings?.find(frame => frame.frameId === 1)?.collectionStatus).toBe('waiting');

    expect(myVault.data.pendingOrphanCosignCount).toBe(2);
    expect(myVault.data.pendingCollectRevenue).toBe(42n);
    expect(myVault.collectBuilder.getBitcoinSigningRequests()[0].releaseRequest.destinationSatoshis).toBe(900n);

    const onFinalized = blockWatchEventOn.mock.calls.find(([event]) => event === 'finalized')![1];
    blockEvents.splice(
      0,
      1,
      { event: { section: 'bitcoinLocks', method: 'BitcoinLockCreated', data: { vaultId: 8 } } },
      { event: { section: 'bitcoinLocks', method: 'OrphanedUtxoReleaseRequested', data: { vaultId: 8 } } },
      { event: { section: 'vaults', method: 'FundsLocked', data: { vaultId: 8 } } },
    );
    await onFinalized([{ blockNumber: 9, blockHash: '0x09' }]);

    expect(myVault.data.createdVault).toBeInstanceOf(Vault);
    expect(pendingCosigns).toHaveBeenCalledTimes(1);
    expect(frameRevenues).toHaveBeenCalledTimes(1);

    orphanDetails.push([
      { args: ['SyntheticOrphanOwner', { txid: `0x${'42'.repeat(32)}`, outputIndex: 2 }] },
      {
        ...orphanDetails[0][1],
        satoshis: 2_000n,
        cosignRequest: {
          ...orphanDetails[0][1].cosignRequest,
          toScriptPubkey: new Uint8Array([0, 20, ...new Array(20).fill(2)]),
        },
      },
    ]);
    blockEvents.splice(0, blockEvents.length, { event: requestEvent });
    await onFinalized([{ blockNumber: 10, blockHash: '0x10' }]);

    expect(myVault.data.pendingOrphanCosignCount).toBe(3);
    const signingRequests = myVault.collectBuilder.getBitcoinSigningRequests();
    expect(signingRequests).toHaveLength(3);
    expect(myVault.collectBuilder.getNotice()?.signatureCount).toBe(signingRequests.length);
    expect(signingRequests[2].utxos[0].utxoRef.vout).toBe(2);
    expect(signingRequests[2].releaseRequest.destinationSatoshis).toBe(1_900n);
    expect(signingRequests[2].releaseRequest.toScriptPubkey).toBe(`0x0014${'02'.repeat(20)}`);
    expect(myVault.data.pendingCollectRevenue).toBe(42n);
    expect(refreshExternalLocks).toHaveBeenCalledWith(finalizedApi);

    refreshExternalLocks.mockClear();
    blockEvents.splice(0, 1, {
      event: { section: 'bitcoinLocks', method: 'BitcoinSpentAfterRelease', data: { vaultId: 7 } },
    });
    await onFinalized([{ blockNumber: 11, blockHash: '0x11' }]);
    expect(refreshExternalLocks).toHaveBeenCalledWith(finalizedApi);

    refreshExternalLocks.mockClear();
    blockEvents.splice(0, 1, {
      event: { section: 'bitcoinLocks', method: 'BitcoinLockTerminated', data: { vaultId: 7 } },
    });
    await onFinalized([{ blockNumber: 12, blockHash: '0x12' }]);
    expect(refreshExternalLocks).toHaveBeenCalledWith(finalizedApi);

    // Queued events may predate an already-completed return. Current approvals use the newest finalized state.
    pendingCosigns.mockResolvedValue([]);
    getBlockEventsWithSpec.mockResolvedValueOnce({
      api: {
        ...finalizedApi,
        query: {
          ...finalizedApi.query,
          vaults: {
            ...finalizedApi.query.vaults,
            orphanedUtxoAccountsByVaultId: {
              entries: async () => [[{ args: [7, 'SyntheticOrphanOwner'] }, 3]],
            },
          },
        },
      },
      events: [{ event: requestEvent }, { event: vaultEvent }],
      specVersion: 159,
    });
    await onFinalized([{ blockNumber: 13, blockHash: '0x13' }]);

    expect(myVault.data.pendingCollectRevenue).toBe(84n);
    expect(myVault.data.pendingOrphanCosignCount).toBe(0);
    expect(myVault.collectBuilder.getBitcoinSigningRequests()).toEqual([]);
    expect(myVault.collectBuilder.getNotice()?.signatureCount ?? 0).toBe(0);

    myVault.data.isLoaded = true;
    const account: IArgonAccountBalance = {
      address: myVault.walletKeys.vaultingAddress,
      wallet: new WalletForArgon('operational', myVault.walletKeys.vaultingAddress, Promise.resolve(db)),
      availableMicrogons: 0n,
      availableMicronots: 0n,
      reservedMicrogons: 89n,
      reservedMicronots: 0n,
      microgonHolds: [
        { id: { type: 'Vaults', value: { type: 'EnterVault' } }, amount: 5n },
        { id: { type: 'Vaults', value: { type: 'PendingCollect' } }, amount: 84n },
      ],
      micronotHolds: [],
    };
    const source = new VaultFinancials(myVault, {
      lastFinalizedCompletedFrameId: 1,
      data: { bondLots: [], bondHistory: [], dailyEarnings: [], isLoaded: true },
    });
    const book = new FinancialPositionBook();
    book.setScope({ ownedAccounts: [myVault.walletKeys.defaultArgonAddress] });

    const loadPositionHistory = myVault.history.loadPositionHistory.bind(myVault.history);
    let queuedUnrelatedBlock = false;
    const readHistory = vi.spyOn(myVault.history, 'loadPositionHistory').mockImplementation(async () => {
      const history = await loadPositionHistory();
      if (!queuedUnrelatedBlock) {
        queuedUnrelatedBlock = true;
        myVault.revenuePublication = myVault.revenuePublication.then(() => undefined);
      }
      return history;
    });

    book.publish(book.beginRefresh('vaulting'), await source.loadPositions({ account, liveArgonotRateMicrogons: 0n }), {
      observedAt: new Date(),
    });
    expect(book.snapshots.find(snapshot => snapshot.group === 'vaulting')?.state).toBe('ready');
    expect(book.snapshots.find(snapshot => snapshot.group === 'vaulting')?.positions[0]).toMatchObject({
      currentValue: 89n,
      paidIncome: 0n,
    });

    readHistory.mockRejectedValueOnce(new Error('history temporarily unavailable'));
    const failedRead = book.beginRefresh('vaulting');
    await expect(source.loadPositions({ account, liveArgonotRateMicrogons: 0n })).rejects.toThrow(
      'history temporarily unavailable',
    );
    book.fail(failedRead, 'history temporarily unavailable');
    expect(book.snapshots.find(snapshot => snapshot.group === 'vaulting')?.state).toBe('stale');

    book.publish(book.beginRefresh('vaulting'), await source.loadPositions({ account, liveArgonotRateMicrogons: 0n }), {
      observedAt: new Date(),
    });
    expect(book.snapshots.find(snapshot => snapshot.group === 'vaulting')).toMatchObject({
      state: 'ready',
      positions: [expect.objectContaining({ currentValue: 89n, paidIncome: 0n })],
    });

    let releaseHistoryRead!: () => void;
    let historyReadStarted!: () => void;
    const historyReadStartedPromise = new Promise<void>(resolve => (historyReadStarted = resolve));
    const releaseHistoryReadPromise = new Promise<void>(resolve => (releaseHistoryRead = resolve));
    readHistory.mockImplementationOnce(async () => {
      const history = await loadPositionHistory();
      historyReadStarted();
      await releaseHistoryReadPromise;
      return history;
    });

    const beforeRevenuePublication = source.loadPositions({ account, liveArgonotRateMicrogons: 0n });
    await historyReadStartedPromise;
    const uncollectedBlock = { blockNumber: 14, blockHash: '0x14', blockTime: Date.UTC(2026, 6, 1) };
    getBlockEventsWithSpec.mockResolvedValueOnce({
      api: finalizedApi,
      specVersion: 159,
      events: [
        {
          event: { section: 'vaults', method: 'VaultRevenueUncollected', data: { vaultId: 7, amount: 1n, frameId: 1 } },
          phase: { type: 'ApplyExtrinsic', value: 1 },
          topics: [],
        },
      ],
    });
    frameRevenues.mockResolvedValue([{ frameId: 1, uncollectedRevenue: 84n }]);
    const eventReadsBeforePublication = getBlockEventsWithSpec.mock.calls.length;
    const revenuePublication = onFinalized([uncollectedBlock]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(getBlockEventsWithSpec).toHaveBeenCalledTimes(eventReadsBeforePublication);
    expect(await db.vaultRevenueEventsTable.fetchAll()).toEqual([]);

    releaseHistoryRead();
    const beforePositions = await beforeRevenuePublication;
    expect(beforePositions.find(position => position.kind === 'vault')?.revenueHistory).toEqual([]);
    await revenuePublication;

    const afterPositions = await source.loadPositions({ account, liveArgonotRateMicrogons: 0n });
    expect(afterPositions.find(position => position.kind === 'vault')?.revenueHistory).toEqual([
      expect.objectContaining({ source: 'vaultBurn', amount: 1n, blockNumber: 14 }),
    ]);

    const revision = myVault.data.financialRevision;
    const collectedBlock = { blockNumber: 15, blockHash: '0x15', blockTime: Date.UTC(2026, 6, 1) };
    const collectedEvents = [
      {
        event: {
          section: 'vaults',
          method: 'VaultCollected',
          data: { vaultId: 7, collectedRevenueMicrogons: 84n, grossRevenueMicrogons: 100n },
        },
        phase: { type: 'ApplyExtrinsic', value: 1 },
        topics: [],
      },
    ];
    getBlockEventsWithSpec.mockImplementation(async (header?: { blockNumber: number }) => ({
      api: finalizedApi,
      specVersion: 163,
      events: header?.blockNumber === 15 ? collectedEvents : [],
    }));
    frameRevenues.mockResolvedValue([{ frameId: 1, uncollectedRevenue: 0n }]);
    await db.execute(`CREATE TEMP TRIGGER FailVaultRevenue BEFORE INSERT ON VaultRevenueEvents
      BEGIN SELECT RAISE(ABORT, 'disk temporarily unavailable'); END`);
    await onFinalized([collectedBlock]);
    expect(myVault.data.pendingCollectRevenue).toBe(84n);
    expect(myVault.data.financialRevision).toBe(revision);
    expect(await db.vaultRevenueEventsTable.fetchAll()).toEqual([
      expect.objectContaining({ source: 'vaultBurn', amount: 1n, blockNumber: 14 }),
    ]);
    expect((await db.syncStateTable.get(SyncStateKeys.VaultRevenue))?.throughBlock).toBe(14);
    await db.execute('DROP TRIGGER FailVaultRevenue');
    frameRevenues.mockRejectedValueOnce(new Error('chain temporarily unavailable'));
    await onFinalized([{ ...collectedBlock, blockNumber: 16, blockHash: '0x16' }]);
    expect(await db.vaultRevenueEventsTable.fetchAll()).toEqual([
      expect.objectContaining({ source: 'vaultBurn', amount: 1n, blockNumber: 14 }),
      expect.objectContaining({ source: 'vaultCollect', amount: 84n, blockNumber: 15 }),
    ]);
    expect(myVault.pendingRevenueFrames).toEqual([{ frameId: 1, uncollectedEarnings: 84n }]);
    const refresh = book.beginRefresh('vaulting');
    await expect(source.loadPositions({ account, liveArgonotRateMicrogons: 0n })).rejects.toThrow(
      'chain temporarily unavailable',
    );
    book.fail(refresh, 'chain temporarily unavailable');
    expect(book.snapshots.find(snapshot => snapshot.group === 'vaulting')).toMatchObject({
      state: 'stale',
      positions: [expect.objectContaining({ currentValue: 89n, paidIncome: 0n })],
    });
    await onFinalized([{ ...collectedBlock, blockNumber: 17, blockHash: '0x17' }]);
    account.microgonHolds.pop();
    book.publish(book.beginRefresh('vaulting'), await source.loadPositions({ account, liveArgonotRateMicrogons: 0n }), {
      observedAt: new Date(),
    });
    expect(book.snapshots.find(snapshot => snapshot.group === 'vaulting')).toMatchObject({
      state: 'ready',
      positions: [expect.objectContaining({ currentValue: 5n, paidIncome: 84n })],
    });
    expect(myVault.data.pendingCollectRevenue).toBe(0n);
    expect(myVault.data.financialRevision).toBeGreaterThan(revision);
    expect(await db.vaultRevenueEventsTable.fetchAll()).toEqual([
      expect.objectContaining({ source: 'vaultBurn', amount: 1n, blockNumber: 14 }),
      expect.objectContaining({ source: 'vaultCollect', amount: 84n, blockNumber: 15 }),
    ]);
    expect((await db.syncStateTable.get(SyncStateKeys.VaultRevenue))?.throughBlock).toBe(17);

    refreshExternalLocks.mockRestore();
    const registry = getOfflineRegistry();
    const basis = { satoshis: 10_000n, microgonsAtTargetPerBtc: 1_000_000n, tick: 12 };
    const borrower = registry.createType('AccountId32', new Uint8Array(32).fill(17)).toString();
    let guaranteedMicrogons = 40n;
    let collateralUnavailable = true;
    const collateralClient = runtimeClient({
      registry,
      consts: finalizedApi.consts,
      query: {
        ...finalizedApi.query,
        bitcoinLocks: {
          ...finalizedApi.query.bitcoinLocks,
          lockIdsByVaultId: { keys: async () => [{ args: [7, 11] }] },
          locksById: {
            multi: async () => [
              registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
                vaultId: 7,
                ownerAccount: new Uint8Array(32).fill(17),
                fundedSatoshis: 10_000n,
                fissionedSatoshis: 10_000n,
              }),
            ],
          },
        },
        bitcoinFissions: {
          fissionIdsByLockId: async () => {
            if (collateralUnavailable) throw new Error('collateral snapshot unavailable');
            return registry.createType('Vec<u32>', [1]);
          },
          fissionByOwnerAndId: async (owner: string, id: number) => {
            if (owner !== borrower || id !== 1)
              return registry.createType('Option<PalletBitcoinFissionsFission>', null);
            return registry.createType('Option<PalletBitcoinFissionsFission>', {
              liquidId: 2,
              lockId: 11,
              satoshis: 10_000n,
              cosignerGuarantee: { basis, guaranteedMicrogons, fundHoldExtensions: {} },
            });
          },
        },
      },
    }) as unknown as AppsCore.ArgonCurrentQueryClient;
    blockWatch.getLatestFinalizedSnapshot.mockResolvedValue({
      block: { blockNumber: 10, blockHash: '0x10' },
      api: collateralClient,
    });
    await expect(myVault.refreshExternalLocks(collateralClient)).rejects.toThrow('collateral snapshot unavailable');
    expect(myVault.data.bitcoinCollateralByLockId).toEqual({});
    collateralUnavailable = false;
    getBlockEventsWithSpec.mockResolvedValueOnce({ api: collateralClient, events: [], specVersion: 161 });
    await onFinalized([{ blockNumber: 18, blockHash: '0x18' }]);
    expect(myVault.data.bitcoinCollateralByLockId[11]).toBe(40n);

    guaranteedMicrogons = 60n;
    blockEvents.splice(
      0,
      blockEvents.length,
      historyEvent(161, 'bitcoinFissions', 'FissionRatcheted', {
        accountId: registry.createType('AccountId32', new Uint8Array(32).fill(17)).toString(),
        fissionId: 1,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: 1_500_000n,
        liquidityPromised: 60n,
        amountMinted: 20n,
        amountBurned: 0n,
      }),
    );
    getBlockEventsWithSpec.mockResolvedValueOnce({ api: collateralClient, events: blockEvents, specVersion: 161 });
    await onFinalized([{ blockNumber: 19, blockHash: '0x19' }]);
    expect(myVault.data.bitcoinCollateralByLockId[11]).toBe(60n);

    const currentVault = myVault.data.createdVault;
    const capitalReads = blockWatch.getApi.mock.calls.length;
    getBlockEventsWithSpec.mockResolvedValueOnce({
      api: collateralClient,
      specVersion: 161,
      events: [
        historyEvent(161, 'bitcoinFissions', 'FissionRatcheted', {
          accountId: registry.createType('AccountId32', new Uint8Array(32).fill(18)).toString(),
          fissionId: 1,
          ratchetNumber: 1,
          microgonsAtTargetPerBtc: 1_500_000n,
          liquidityPromised: 60n,
          amountMinted: 20n,
          amountBurned: 0n,
        }),
      ],
    });
    await onFinalized([{ blockNumber: 20, blockHash: '0x20' }]);
    expect(blockWatch.getApi).toHaveBeenCalledTimes(capitalReads);
    expect(myVault.data.createdVault).toBe(currentVault);
    expect(myVault.data.bitcoinCollateralByLockId[11]).toBe(60n);

    finalizedApi.query.vaults.vaultsById.mockRejectedValueOnce(new Error('capital snapshot unavailable'));
    const onVaultUpdate = subscribeVault.mock.calls[0][1];
    onVaultUpdate(currentVault);
    await vi.waitFor(() => expect(blockWatch.getApi).toHaveBeenCalledTimes(capitalReads + 1));
    expect(myVault.data.createdVault).toBe(currentVault);

    finalizedApi.query.vaults.vaultsById.mockResolvedValueOnce(
      registry.createType<ArgonPrimitivesVault>('ArgonPrimitivesVault', { securitization: 200n }),
    );
    getBlockEventsWithSpec.mockResolvedValueOnce({ api: collateralClient, events: [], specVersion: 161 });
    await onFinalized([{ blockNumber: 21, blockHash: '0x21' }]);
    expect(myVault.data.createdVault?.securitization).toBe(200n);

    finalizedApi.query.vaults.argonotSecuritizationByVaultId.mockResolvedValue({
      heldMicronots: 1_000n,
      committedMicronots: 0n,
      encumberedMicronots: 900n,
    });
    getBlockEventsWithSpec.mockResolvedValueOnce({
      api: finalizedApi,
      specVersion: 161,
      events: [
        historyEvent(161, 'crosschainTransfer', 'MintingAuthorityRegistered', {
          destinationChain: 'Ethereum',
          destinationSigningKey: `0x${'22'.repeat(20)}`,
          accountId: myVault.walletKeys.vaultingAddress,
          approvalQueueNonce: 1n,
        }),
      ],
    });
    await onFinalized([{ blockNumber: 22, blockHash: '0x22' }]);
    expect(myVault.data.argonotCommitment?.encumberedMicronots).toBe(900n);
    expect(myVault.data.createdVault?.availableArgonotWithdrawal(myVault.data.argonotCommitment)).toBe(100n);

    finalizedApi.query.vaults.argonotSecuritizationByVaultId.mockResolvedValue({
      heldMicronots: 1_000n,
      committedMicronots: 0n,
      encumberedMicronots: 0n,
    });
    getBlockEventsWithSpec.mockResolvedValueOnce({
      api: finalizedApi,
      specVersion: 161,
      events: [
        historyEvent(161, 'crosschainTransfer', 'MintingAuthorityDeactivationFinalized', {
          sourceChain: 'Ethereum',
          destinationSigningKey: `0x${'22'.repeat(20)}`,
        }),
      ],
    });
    await onFinalized([{ blockNumber: 23, blockHash: '0x23' }]);
    expect(myVault.data.argonotCommitment?.encumberedMicronots).toBe(0n);
    expect(myVault.data.createdVault?.availableArgonotWithdrawal(myVault.data.argonotCommitment)).toBe(1_000n);

    const intactVault = myVault.data.createdVault;
    const readCapital = blockWatch.getApi.getMockImplementation()!;
    const disconnectedSnapshot = createDeferred<never>();
    const snapshotReads = blockWatch.getLatestFinalizedSnapshot.mock.calls.length;
    blockWatch.getApi.mockRejectedValue(new Error('Synthetic capital disconnect'));
    blockWatch.getLatestFinalizedSnapshot.mockReturnValueOnce(disconnectedSnapshot.promise);
    const disconnectedBlock = { blockNumber: 24, blockHash: '0x24', isNewFrame: true };
    const disconnectedEvents = {
      api: finalizedApi,
      specVersion: 161,
      events: [
        historyEvent(161, 'bitcoinFissions', 'FissionRatcheted', {
          accountId: myVault.data.externalLocks[11].lockDetails.ownerAccount,
          fissionId: 1,
          ratchetNumber: 1,
          microgonsAtTargetPerBtc: 1_500_000n,
          liquidityPromised: 60n,
          amountMinted: 20n,
          amountBurned: 0n,
        }),
      ],
    };
    getBlockEventsWithSpec.mockResolvedValueOnce(disconnectedEvents);
    const failedPublication = onFinalized([disconnectedBlock]);
    await vi.waitFor(() => expect(blockWatch.getLatestFinalizedSnapshot).toHaveBeenCalledTimes(snapshotReads + 1));
    await new Promise<void>(resolve => setImmediate(resolve));
    disconnectedSnapshot.reject(new Error('Synthetic finalized snapshot disconnect'));
    await failedPublication;
    expect(myVault.data.createdVault).toBe(intactVault);

    blockWatch.getApi.mockImplementation(readCapital);
    finalizedApi.query.vaults.vaultsById.mockResolvedValueOnce(
      registry.createType<ArgonPrimitivesVault>('ArgonPrimitivesVault', { securitization: 300n }),
    );
    frameRevenues.mockResolvedValue([{ frameId: 1, uncollectedRevenue: 84n }]);
    getBlockEventsWithSpec
      .mockResolvedValueOnce(disconnectedEvents)
      .mockResolvedValueOnce({ api: finalizedApi, events: [], specVersion: 161 });
    await onFinalized([{ blockNumber: 25, blockHash: '0x25' }]);
    expect(myVault.data.createdVault?.securitization).toBe(300n);
    myVault.unsubscribe();

    frameRevenues.mockRejectedValueOnce(new Error('initial revenue query temporarily unavailable'));
    await myVault.subscribe();
    const retryRefresh = book.beginRefresh('vaulting');
    await expect(source.loadPositions({ account, liveArgonotRateMicrogons: 0n })).rejects.toThrow(
      'initial revenue query temporarily unavailable',
    );
    book.fail(retryRefresh, 'initial revenue query temporarily unavailable');
    expect(book.snapshots.find(snapshot => snapshot.group === 'vaulting')).toMatchObject({
      state: 'stale',
      positions: [expect.objectContaining({ currentValue: 5n, paidIncome: 84n })],
    });
    expect(myVault.pendingRevenueFrames).toEqual([{ frameId: 1, uncollectedEarnings: 84n }]);

    frameRevenues.mockResolvedValue([]);
    getBlockEventsWithSpec.mockResolvedValueOnce({ api: finalizedApi, events: [], specVersion: 161 });
    const retryOnFinalized = blockWatchEventOn.mock.calls.filter(([event]) => event === 'finalized').at(-1)![1];
    await retryOnFinalized([{ blockNumber: 26, blockHash: '0x26' }]);
    book.publish(book.beginRefresh('vaulting'), await source.loadPositions({ account, liveArgonotRateMicrogons: 0n }), {
      observedAt: new Date(),
    });
    expect(book.snapshots.find(snapshot => snapshot.group === 'vaulting')).toMatchObject({
      state: 'ready',
      positions: [expect.objectContaining({ currentValue: 5n, paidIncome: 84n })],
    });
    expect(myVault.pendingRevenueFrames).toEqual([]);
    expect(myVault.data.pendingCollectRevenue).toBe(0n);
    myVault.unsubscribe();
    getMainchainClient.mockRestore();
    getMainchainClients.mockRestore();
  });

  it.each([161, 162])(
    'publishes secured Liquid prices through close, partial repayment, resecuritization and failed refresh on runtime %s',
    async spec => {
      const { myVault } = createVault();
      myVault.data = shallowReactive(myVault.data);
      myVault.data.metadata = { id: 7 } as any;
      (myVault.bitcoinLocks as any).data = { locksByLockId: {} };
      const visibleLiquidValue = computed(() => myVault.data.bitcoinLiquidSecuredValueMicrogons);
      const registry = spec === 162 ? getOfflineRegistry() : new TypeRegistry();
      if (spec !== 162) {
        registry.setMetadata(
          new Metadata(registry, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith(`-${spec}`))![1]),
        );
      }
      const borrower = registry.createType('AccountId32', new Uint8Array(32).fill(17)).toString();
      let closed = false;
      let failed = false;
      let unavailable = false;
      let firstSatoshis = 4_000n;
      let firstRate = 1_000_000n;
      let firstGuarantee = 40n;
      const basis = { satoshis: 10_000n, microgonsAtTargetPerBtc: 1_000_000n, tick: 12 };
      const client = runtimeClient({
        registry,
        query: {
          bitcoinLocks: {
            lockIdsByVaultId: { keys: async () => [{ args: [7, 11] }, { args: [7, 12] }] },
            locksById: {
              multi: async () => [
                registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
                  vaultId: 7,
                  ownerAccount: borrower,
                  fundedSatoshis: 10_000n,
                  fissionedSatoshis: firstSatoshis + (closed ? 0n : 6_000n),
                  cosignerGuarantee: {
                    basis: { ...basis, satoshis: closed ? 10_000n - firstSatoshis : 0n },
                    guaranteedMicrogons: closed ? 80n : 0n,
                    fundHoldExtensions: {},
                  },
                }),
                registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
                  vaultId: 7,
                  ownerAccount: myVault.walletKeys.vaultingAddress,
                  fundedSatoshis: 2_000n,
                  fissionedSatoshis: 2_000n,
                  cosignerGuarantee: { basis: { ...basis, satoshis: 0n }, guaranteedMicrogons: 0n },
                }),
              ],
            },
          },
          bitcoinFissions: {
            fissionIdsByLockId: async (lockId: number) => {
              if (failed) throw new Error('snapshot unavailable');
              return registry.createType('Vec<u32>', lockId === 12 ? [3] : closed ? [1] : [1, 2]);
            },
            fissionByOwnerAndId: async (owner: string, id: number) => {
              if (unavailable) return registry.createType('Option<PalletBitcoinFissionsFission>', null);
              if (owner === myVault.walletKeys.vaultingAddress && id === 3) {
                return registry.createType('Option<PalletBitcoinFissionsFission>', {
                  liquidId: 3,
                  lockId: 12,
                  satoshis: 2_000n,
                  microgonsAtTargetPerBtc: 2_500_000n,
                  liquidityPromised: 45n,
                  cosignerGuarantee: {
                    basis: { ...basis, satoshis: 2_000n, microgonsAtTargetPerBtc: 3_000_000n },
                    guaranteedMicrogons: 50n,
                  },
                });
              }
              if (owner !== borrower || ![1, 2].includes(id)) {
                return registry.createType('Option<PalletBitcoinFissionsFission>', null);
              }
              return registry.createType('Option<PalletBitcoinFissionsFission>', {
                liquidId: id,
                lockId: 11,
                satoshis: id === 1 ? firstSatoshis : 6_000n,
                microgonsAtTargetPerBtc: 900_000n,
                liquidityPromised: id === 1 ? 35n : 75n,
                cosignerGuarantee: {
                  basis: {
                    ...basis,
                    satoshis: id === 1 ? firstSatoshis : 6_000n,
                    microgonsAtTargetPerBtc: id === 1 ? firstRate : 2_000_000n,
                  },
                  guaranteedMicrogons: id === 1 ? firstGuarantee : 80n,
                },
              });
            },
          },
        },
      }) as unknown as AppsCore.ArgonCurrentQueryClient;

      expect(visibleLiquidValue.value).toBeUndefined();
      await myVault.refreshExternalLocks(client);
      // Recorded secured prices give 40 + 120 for the member and 60 for the operator.
      // These differ from the current Liquid terms and from the 170 total collateral.
      expect(visibleLiquidValue.value).toBe(220n);
      expect(myVault.data.bitcoinCollateralByLockId).toEqual({ 11: 120n, 12: 50n });
      expect(myVault.data.externalLocks[11].satoshis).toBe(10_000n);
      expect(myVault.data.externalLocks[12]).toBeUndefined();
      const lastLocks = myVault.data.externalLocks;
      const lastCollateral = myVault.data.bitcoinCollateralByLockId;
      failed = true;
      await expect(myVault.refreshExternalLocks(client)).rejects.toThrow('snapshot unavailable');
      expect(myVault.data.externalLocks).toBe(lastLocks);
      expect(myVault.data.bitcoinCollateralByLockId).toBe(lastCollateral);
      expect(visibleLiquidValue.value).toBe(220n);

      failed = false;
      unavailable = true;
      await expect(myVault.refreshExternalLocks(client)).rejects.toThrow('Fission collateral');
      expect(myVault.data.externalLocks).toBe(lastLocks);
      expect(myVault.data.bitcoinCollateralByLockId).toBe(lastCollateral);
      expect(visibleLiquidValue.value).toBe(220n);

      unavailable = false;
      closed = true;
      await myVault.refreshExternalLocks(client);
      // Closing a Liquid transfers its collateral to ordinary BTC; its price leaves the total.
      expect(myVault.data.bitcoinCollateralByLockId).toEqual({ 11: 120n, 12: 50n });
      expect(myVault.data.externalLocks[11].lockDetails.fissionedSatoshis).toBe(4_000n);
      expect(visibleLiquidValue.value).toBe(100n);

      firstSatoshis = 2_000n;
      firstGuarantee = 20n;
      await myVault.refreshExternalLocks(client);
      expect(visibleLiquidValue.value).toBe(80n);

      firstRate = 2_500_000n;
      firstGuarantee = 50n;
      await myVault.refreshExternalLocks(client);
      expect(visibleLiquidValue.value).toBe(110n);
    },
  );

  it('does not add the informational tip to the actual transaction fee twice', () => {
    const { myVault } = createVault();
    myVault.data.metadata = { operationalFeeMicrogons: 10n } as any;

    (myVault as unknown as IMyVaultTestTarget).recordFee({ finalFee: 5n, finalFeeTip: 2n });

    expect(myVault.data.metadata!.operationalFeeMicrogons).toBe(15n);
  });

  it('reuses a recent submitted cosign tx', async () => {
    const txInfo = createTxInfo({
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
      metadataJson: { lockId: 11, releaseNumber: 1 },
    });
    const { myVault } = createVault({ txInfos: [txInfo], finalizedHeight: 101 });

    const latestTxAttempt = await myVault.bitcoinLockCosign.findLatestAttempt(11, 1);

    expect(latestTxAttempt).toMatchObject({ txInfo, txAttemptState: TxAttemptState.Pending });
  });

  it('ignores an old submitted cosign tx after the grace window', async () => {
    const txInfo = createTxInfo({
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
      metadataJson: { lockId: 12, releaseNumber: 1 },
    });
    const { myVault } = createVault({ txInfos: [txInfo], finalizedHeight: 103 });

    const latestTxAttempt = await myVault.bitcoinLockCosign.findLatestAttempt(12, 1);

    expect(latestTxAttempt).toMatchObject({ txInfo, txAttemptState: TxAttemptState.Replace });
  });

  it('ignores a dropped cosign tx immediately so it can be retried', async () => {
    const txInfo = createTxInfo({
      id: 20,
      status: TransactionStatus.Submitted,
      txNonce: 7,
      submittedAtBlockHeight: 100,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
      metadataJson: { lockId: 20, releaseNumber: 1 },
    });
    const { myVault } = createVault({
      txInfos: [txInfo],
      finalizedHeight: 100,
      historyByTxId: {
        20: [{ id: 1, transactionId: 20, status: TransactionHistoryStatus.Dropped }],
      },
    });

    const latestTxAttempt = await myVault.bitcoinLockCosign.findLatestAttempt(20, 1);

    expect(latestTxAttempt).toMatchObject({ txInfo, txAttemptState: TxAttemptState.Replace });
  });

  it('ignores a reorged in-block cosign tx after the grace window', async () => {
    const txInfo = createTxInfo({
      status: TransactionStatus.InBlock,
      submittedAtBlockHeight: 100,
      blockHeight: 100,
      blockHash: '0xold',
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
      metadataJson: { lockId: 13, releaseNumber: 1 },
    });
    const { myVault, blockWatch } = createVault({
      txInfos: [txInfo],
      finalizedHeight: 103,
      headerByHeight: { 100: '0xnew' },
    });

    const latestTxAttempt = await myVault.bitcoinLockCosign.findLatestAttempt(13, 1);

    expect(blockWatch.getHeader).toHaveBeenCalledWith(100);
    expect(latestTxAttempt).toMatchObject({ txInfo, txAttemptState: TxAttemptState.Replace });
  });

  it('ignores a retracted cosign once the nonce lane has moved on-chain', async () => {
    const txInfo = createTxInfo({
      id: 23,
      status: TransactionStatus.InBlock,
      txNonce: 7,
      submittedAtBlockHeight: 100,
      blockHeight: 100,
      blockHash: '0xold',
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
      metadataJson: { lockId: 23, releaseNumber: 1 },
    });
    const newerTxInfo = createTxInfo({
      id: 24,
      status: TransactionStatus.Finalized,
      txNonce: 8,
      submittedAtBlockHeight: 101,
      accountAddress: txInfo.tx.accountAddress,
      extrinsicType: ExtrinsicType.VaultCollect,
      metadataJson: { cosignedReleases: [] },
    });
    const { myVault } = createVault({
      txInfos: [txInfo, newerTxInfo],
      finalizedHeight: 101,
      headerByHeight: { 100: '0xold' },
      historyByTxId: {
        23: [{ id: 1, transactionId: 23, status: TransactionHistoryStatus.Retracted }],
      },
    });

    const latestTxAttempt = await myVault.bitcoinLockCosign.findLatestAttempt(23, 1);

    expect(latestTxAttempt).toMatchObject({ txInfo, txAttemptState: TxAttemptState.Replace });
  });

  it('ignores failed finalized collect attempts as cosign carriers', async () => {
    const txInfo = createTxInfo({
      id: 26,
      status: TransactionStatus.Finalized,
      extrinsicType: ExtrinsicType.VaultCollect,
      metadataJson: { cosignedReleases: [{ lockId: 26, releaseNumber: 1 }] },
      blockExtrinsicErrorJson: { message: 'PendingCosignsBeforeCollect' },
    });
    const { myVault } = createVault({
      txInfos: [txInfo],
      finalizedHeight: 101,
    });

    const latestTxAttempt = await myVault.bitcoinLockCosign.findLatestAttempt(26, 1);

    expect(latestTxAttempt).toMatchObject({ txInfo, txAttemptState: TxAttemptState.Replace });
  });

  it('prunes stale standalone cosign progress when the utxo is no longer pending', async () => {
    const txInfo = createTxInfo({
      status: TransactionStatus.Submitted,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
      metadataJson: { lockId: 16, releaseNumber: 1 },
    });
    const { myVault } = createVault();
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({} as any);
    const testVault = myVault as unknown as IMyVaultTestTarget;
    vi.spyOn(testVault, 'updateCollectDeadlines').mockImplementation(() => undefined);

    myVault.data.pendingCosignLocksById.set(16, { targetValue: 1_000n, releaseNumber: 1 });
    myVault.data.myPendingBitcoinCosignTxInfosByLockId.set(16, txInfo as TransactionInfo<IBitcoinLockCosignMetadata>);

    await testVault.recordPendingCosignUtxos([], 0);

    expect(myVault.data.pendingCosignLocksById.size).toBe(0);
    expect(myVault.data.myPendingBitcoinCosignTxInfosByLockId.size).toBe(0);

    getMainchainClient.mockRestore();
  });

  it('submits combined vault securitization through TxSubmitter and tracks both amounts', async () => {
    const { myVault, trackTxResult } = createVault();
    const tx = createMockTxResultTx();
    const sign = vi.spyOn(AppsCore.TxSubmitter.prototype, 'sign').mockResolvedValue(tx.signedTx as any);
    const txResultInfo = createTxInfo({
      extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
      metadataJson: {
        securitizationMicrogons: 1_100n,
        vaultId: 7,
      },
    });
    myVault.data.createdVault = {
      vaultId: 7,
      securitization: 1_000n,
      securitizationTarget: 900n,
    } as any;
    myVault.data.argonotCommitment = {
      ...myVault.data.argonotCommitment,
      heldMicronots: 100n,
      committedMicronots: 100n,
    };
    const buildSecuritizationTx = vi
      .spyOn(myVault as unknown as { buildSecuritizationTx: MyVault['buildSecuritizationTx'] }, 'buildSecuritizationTx')
      .mockResolvedValue(tx as any);
    vi.spyOn(myVault as any, 'onIncreaseVaultSecuritization').mockResolvedValue(undefined);
    trackTxResult.mockResolvedValue(txResultInfo);
    const client = {
      genesisHash: { toHex: () => '0xgenesis' },
      runtimeVersion: {
        specVersion: { toNumber: () => 151 },
        transactionVersion: { toNumber: () => 5 },
      },
      registry: { signedExtensions: ['AuthorizeCall', 'CheckMetadataHash'] },
      rpc: {
        chain: {
          getHeader: vi.fn(async () => ({ number: { toNumber: () => 170 } })),
        },
        system: {
          accountNextIndex: vi.fn(async () => 9),
          dryRun: vi.fn(async () => ({ toHuman: () => ({ Ok: { Ok: [] } }) })),
        },
      },
    };
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);

    try {
      const result = await myVault.setVaultSecuritization({
        securitizationMicrogons: 1_100n,
        committedMicronots: 350n,
        metadata: { moveFrom: 'VaultingHold', moveTo: 'VaultingSecurity' },
      });

      expect(buildSecuritizationTx).toHaveBeenCalledWith(
        {
          securitizationMicrogons: 1_100n,
          committedMicronots: 350n,
        },
        client,
      );
      expect(tx.signedTx.send).toHaveBeenCalledTimes(1);
      expect(trackTxResult).toHaveBeenCalledWith({
        txResult: expect.objectContaining({
          extrinsic: expect.objectContaining({
            nonce: 9,
            submittedAtBlockNumber: 170,
          }),
        }),
        extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
        metadata: {
          securitizationMicrogons: 1_100n,
          securitizationChangeMicrogons: 100n,
          securitizationTargetChangeMicrogons: 200n,
          committedMicronots: 350n,
          argonotChangeMicronots: 250n,
          vaultId: 7,
          moveFrom: 'VaultingHold',
          moveTo: 'VaultingSecurity',
        },
      });
      expect(result).toBe(txResultInfo);
    } finally {
      sign.mockRestore();
      getMainchainClient.mockRestore();
    }
  });

  it('publishes the current securitization transaction until its post-processing finishes', async () => {
    const finalizationResolvers: Array<() => void> = [];
    const createPendingTxInfo = (id: number) => {
      const waitForFinalizedBlock = new Promise<void>(resolve => finalizationResolvers.push(resolve));
      return {
        tx: { id },
        txResult: { waitForFinalizedBlock },
        createPostProcessor: vi.fn(() => ({ resolve: vi.fn(), reject: vi.fn() })),
      } as unknown as TransactionInfo<IVaultIncreaseAllocationMetadata>;
    };
    const firstTxInfo = createPendingTxInfo(41);
    const secondTxInfo = createPendingTxInfo(42);
    const { myVault } = createVault();
    myVault.data = reactive(myVault.data) as typeof myVault.data;
    const testVault = myVault as unknown as IMyVaultTestTarget;
    vi.spyOn(testVault, 'trackTxResultFee').mockResolvedValue(undefined);
    vi.spyOn(myVault, 'recordFinalizedVaultCapital').mockResolvedValue(undefined);

    const firstProcessing = testVault.onIncreaseVaultSecuritization(firstTxInfo);
    expect(myVault.data.pendingAllocateTxInfo?.tx.id).toBe(41);

    const secondProcessing = testVault.onIncreaseVaultSecuritization(secondTxInfo);
    expect(myVault.data.pendingAllocateTxInfo?.tx.id).toBe(42);

    finalizationResolvers[0]();
    await firstProcessing;
    expect(myVault.data.pendingAllocateTxInfo?.tx.id).toBe(42);

    finalizationResolvers[1]();
    await secondProcessing;
    expect(myVault.data.pendingAllocateTxInfo).toBeNull();
  });

  it('uses the selected final ARGN and ARGNOT securitization amounts', async () => {
    const { myVault } = createVault();
    const registry = getOfflineRegistry();
    const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
    const nativeFunding = decorateExtrinsics(registry, metadata.asLatest, metadata.version).vaults.modifyFunding;
    const fundingTx = { id: 'funding' };
    const commitmentTx = { id: 'commitment' };
    const batchTx = { id: 'batch' };
    myVault.data.createdVault = Object.assign(
      createTestVault({ vaultId: 7, operatorAccountId: myVault.walletKeys.vaultingAddress, delegateAccountId: null }),
      {
        vaultId: 7,
        securitization: 1_000n,
        securitizationTarget: 1_000n,
        securitizationReleaseSchedule: new Map(),
      },
    );
    myVault.data.argonotCommitment = {
      ...myVault.data.argonotCommitment,
      heldMicronots: 100n,
      committedMicronots: 100n,
    };
    const client = {
      tx: {
        vaults: {
          modifyFunding: Object.assign(
            vi.fn(() => fundingTx),
            { meta: nativeFunding.meta },
          ),
          setArgonotSecuritization: vi.fn(() => commitmentTx),
        },
        utility: {
          batchAll: vi.fn(() => batchTx),
        },
      },
    };

    const result = await myVault.buildSecuritizationTx(
      {
        securitizationMicrogons: 900n,
        committedMicronots: 80n,
      },
      client as any,
    );

    expect(client.tx.vaults.modifyFunding).toHaveBeenCalledWith(7, 900n);
    expect(client.tx.vaults.setArgonotSecuritization).toHaveBeenCalledWith(80n);
    expect(client.tx.utility.batchAll).toHaveBeenCalledWith([fundingTx, commitmentTx]);
    expect(result).toBe(batchTx);
  });

  it('reuses the pending collect tx instead of resubmitting collect work', async () => {
    const txInfo = createTxInfo({
      extrinsicType: ExtrinsicType.VaultCollect,
      metadataJson: {
        vaultId: 7,
        actionType: 'collectRevenue',
        expectedCollectRevenue: 0n,
        cosignedReleases: [],
        moveTo: 'VaultingHold',
      },
    }) as TransactionInfo<any>;
    const { myVault, collect, submitAndWatch } = createVault({ submitAndWatch: vi.fn() });
    myVault.data.pendingCollectTxInfo = txInfo;
    txInfo.createPostProcessor();
    const getFinalizedClient = vi.spyOn(mainchainStore, 'getFinalizedClient').mockResolvedValue({} as any);

    const result = await collect.collectVault({ moveTo: 'VaultingHold' as any });

    expect(result).toBe(txInfo);
    expect(submitAndWatch).not.toHaveBeenCalled();

    getFinalizedClient.mockRestore();
  });

  it('returns the in-flight collect tx without starting collateralization work', async () => {
    const collectTxInfo = createTxInfo({
      extrinsicType: ExtrinsicType.VaultCollect,
      metadataJson: {
        vaultId: 7,
        actionType: 'collectRevenue',
        expectedCollectRevenue: 40n,
        cosignedReleases: [],
        moveTo: 'VaultingHold',
      },
    }) as TransactionInfo<any>;
    const { myVault, collect, mintingAuthorities, submitAndWatch } = createVault();
    myVault.data.pendingCollectTxInfo = collectTxInfo;
    collectTxInfo.createPostProcessor();

    const result = await collect.collectVault({ moveTo: 'VaultingHold' as any });

    expect(result).toBe(collectTxInfo);
    expect(submitAndWatch).not.toHaveBeenCalled();
    expect(mintingAuthorities.refresh).not.toHaveBeenCalled();
    expect(mintingAuthorities.authorize).not.toHaveBeenCalled();
  });

  it('refreshes finalized alert state when no collect batch is available', async () => {
    const { myVault, collect, mintingAuthorities } = createVault();
    myVault.data.createdVault = { vaultId: 7 } as any;
    myVault.data.metadata = { id: 7 } as any;
    myVault.data.pendingCollectRevenue = 42n;
    myVault.data.pendingOrphanCosignCount = 1;
    vi.spyOn(myVault as unknown as IMyVaultTestTarget, 'updateCollectDeadlines').mockImplementation(() => undefined);
    const getFinalizedClient = vi.spyOn(mainchainStore, 'getFinalizedClient').mockResolvedValue({
      query: {
        vaults: {
          pendingCosignsByVault: { keys: vi.fn(async () => []) },
          revenuePerFrameByVault: vi.fn(async () => []),
        },
      },
    } as any);
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({} as any);
    vi.spyOn(myVault.collectBuilder, 'buildPendingSubmission').mockResolvedValue(undefined);

    await expect(collect.collectVault({ moveTo: 'VaultingHold' as any })).resolves.toBeUndefined();
    expect(mintingAuthorities.authorize).not.toHaveBeenCalled();
    expect(myVault.data.pendingCollectRevenue).toBe(0n);
    expect(myVault.data.pendingOrphanCosignCount).toBe(0);

    getFinalizedClient.mockRestore();
    getMainchainClient.mockRestore();
  });

  it('submits all current orphan cosigns before collecting revenue', async () => {
    const firstOrphanTx = { kind: 'first-orphan-cosign' };
    const secondOrphanTx = { kind: 'second-orphan-cosign' };
    const collectTx = { kind: 'collect' };
    const batchAll = vi.fn(() => ({ kind: 'batch' }));
    const collect = vi.fn(() => collectTx);
    const client = {
      query: {
        vaults: {
          pendingCosignsByVault: {
            keys: vi.fn(async () =>
              [0, 1].map(outputIndex => ({
                args: [
                  7,
                  [
                    '0x00',
                    {
                      type: 'Orphan',
                      value: { owner: 'SyntheticOrphanOwner', utxoRef: { txid: `0x${'42'.repeat(32)}`, outputIndex } },
                    },
                  ],
                ],
              })),
            ),
          },
          revenuePerFrameByVault: vi.fn().mockResolvedValue([{ uncollectedRevenue: 40n }]),
        },
      },
      tx: {
        utility: { batchAll },
        treasuryPositions: { collect },
      },
    };
    const finalizedClient = client;
    const { myVault } = createVault();
    myVault.data.createdVault = { vaultId: 7 } as any;
    myVault.data.pendingOrphanCosignCount = 2;
    const firstOrphanMetadata = {
      lockId: 8,
      ownerAccount: 'owner-1',
      txid: 'a'.repeat(64),
      vout: 2,
      vaultSignatureHex: '0x1234',
    };
    const secondOrphanMetadata = {
      ...firstOrphanMetadata,
      txid: 'b'.repeat(64),
    };
    vi.spyOn(myVault as unknown as IMyVaultTestTarget, 'buildPendingOrphanCosignTxs')
      .mockResolvedValueOnce([{ tx: firstOrphanTx, metadata: firstOrphanMetadata }])
      .mockResolvedValueOnce([
        { tx: firstOrphanTx, metadata: firstOrphanMetadata },
        { tx: secondOrphanTx, metadata: secondOrphanMetadata },
      ]);

    const partialSubmission = await myVault.collectBuilder.buildPendingSubmission({
      client: client as any,
      finalizedClient: finalizedClient as any,
      moveTo: 'VaultingHold' as any,
    });

    expect(collect).not.toHaveBeenCalled();
    expect(partialSubmission?.txs).toEqual([firstOrphanTx]);
    expect(partialSubmission?.metadata.actionType).toBe('cosignBitcoin');

    const completeSubmission = await myVault.collectBuilder.buildPendingSubmission({
      client: client as any,
      finalizedClient: finalizedClient as any,
      moveTo: 'VaultingHold' as any,
    });

    expect(completeSubmission?.txs).toEqual([firstOrphanTx, secondOrphanTx, collectTx]);
    expect(completeSubmission?.metadata).toMatchObject({
      actionType: 'collectRevenue',
      cosignedOrphanUtxos: [firstOrphanMetadata, secondOrphanMetadata],
    });
  });

  it('batches council approvals into collect work', async () => {
    const buildApprovePendingGatewayUpdateTxs = vi.fn(async () => [{ kind: 'queue-approval' }]);
    const batchAll = vi.fn(() => ({ kind: 'batch' }));
    const collect = vi.fn(() => ({ kind: 'collect' }));
    const client = {
      query: {
        vaults: {
          pendingCosignsByVault: { keys: vi.fn().mockResolvedValue([]) },
          revenuePerFrameByVault: vi.fn().mockResolvedValue([{ uncollectedRevenue: 40n }]),
        },
      },
      tx: {
        crosschainTransfer: {},
        utility: {
          batchAll,
        },
        treasuryPositions: { collect },
      },
    };
    const { myVault, globalCouncil, mintingAuthorities } = createVault();
    myVault.data.createdVault = {
      vaultId: 7,
    } as any;
    globalCouncil.refresh.mockResolvedValue([
      { approvalHash: '0x' + '11'.repeat(32) },
      { approvalHash: '0x' + '22'.repeat(32) },
    ]);
    globalCouncil.buildApprovePendingGatewayUpdateTxs = buildApprovePendingGatewayUpdateTxs;
    mintingAuthorities.refresh.mockResolvedValue([
      {
        authorityIndex: 2,
        destinationSigningKey: '0x' + '33'.repeat(20),
        transferId: '0x' + '44'.repeat(32),
        authorizationHash: '0x' + '55'.repeat(32),
        microgonCollateral: 0n,
        micronotCollateral: 25n,
      },
    ]);
    vi.spyOn(myVault as unknown as IMyVaultTestTarget, 'buildPendingOrphanCosignTxs').mockResolvedValue([]);

    const submission = await myVault.collectBuilder.buildPendingSubmission({
      client: client as any,
      finalizedClient: client as any,
      moveTo: 'VaultingHold' as any,
    });

    expect(collect).toHaveBeenCalledWith();
    expect(submission?.txs).toEqual([{ kind: 'queue-approval' }, { kind: 'collect' }]);
    expect(submission).toEqual({
      txs: [{ kind: 'queue-approval' }, { kind: 'collect' }],
      metadata: {
        vaultId: 7,
        actionType: 'collectRevenue',
        councilApprovalCount: 2,
        expectedCollectRevenue: 40n,
        cosignedReleases: [],
        cosignedOrphanUtxos: [],
        moveTo: 'VaultingHold',
      },
    });
  });

  it('does not let collateralization block collect work', async () => {
    const buildApprovePendingGatewayUpdateTxs = vi.fn(async () => []);
    const batchAll = vi.fn(() => ({ kind: 'batch' }));
    const collect = vi.fn(() => ({ kind: 'collect' }));
    const client = {
      query: {
        vaults: {
          pendingCosignsByVault: { keys: vi.fn().mockResolvedValue([]) },
          revenuePerFrameByVault: vi.fn().mockResolvedValue([{ uncollectedRevenue: 40n }]),
        },
      },
      tx: {
        crosschainTransfer: {},
        utility: {
          batchAll,
        },
        treasuryPositions: { collect },
      },
    };
    const { myVault, globalCouncil, mintingAuthorities } = createVault();
    myVault.data.createdVault = {
      vaultId: 7,
    } as any;
    globalCouncil.refresh.mockResolvedValue([]);
    globalCouncil.buildApprovePendingGatewayUpdateTxs = buildApprovePendingGatewayUpdateTxs;
    mintingAuthorities.refresh.mockResolvedValue([
      {
        authorityIndex: 2,
        destinationSigningKey: '0x' + '33'.repeat(20),
        transferId: '0x' + '44'.repeat(32),
        authorizationHash: '0x' + '55'.repeat(32),
        microgonCollateral: 0n,
        micronotCollateral: 25n,
      },
      {
        authorityIndex: 3,
        destinationSigningKey: '0x' + '44'.repeat(20),
        transferId: '0x' + '66'.repeat(32),
        authorizationHash: '0x' + '77'.repeat(32),
        microgonCollateral: 0n,
        micronotCollateral: 15n,
      },
    ]);
    vi.spyOn(myVault as unknown as IMyVaultTestTarget, 'buildPendingOrphanCosignTxs').mockResolvedValue([]);

    const submission = await myVault.collectBuilder.buildPendingSubmission({
      client: client as any,
      finalizedClient: client as any,
      moveTo: 'VaultingHold' as any,
    });

    expect(batchAll).not.toHaveBeenCalled();
    expect(collect).toHaveBeenCalledWith();
    expect(submission).toEqual({
      txs: [{ kind: 'collect' }],
      metadata: {
        vaultId: 7,
        actionType: 'collectRevenue',
        councilApprovalCount: 0,
        expectedCollectRevenue: 40n,
        cosignedReleases: [],
        cosignedOrphanUtxos: [],
        moveTo: 'VaultingHold',
      },
    });
  });

  it('ignores failed orphan cosign txs', async () => {
    const txInfo = createTxInfo({
      status: TransactionStatus.TimedOutWaitingForBlock,
      submittedAtBlockHeight: 100,
      extrinsicType: ExtrinsicType.VaultCosignOrphanedUtxoRelease,
      metadataJson: {
        ownerAccount: 'owner-1',
        txid: 'a'.repeat(64),
        vout: 2,
      },
    });
    const { myVault } = createVault({ txInfos: [txInfo], finalizedHeight: 103 });

    const latestTxAttempt = await myVault.findLatestOrphanCosignTxAttempt({
      ownerAccount: 'owner-1',
      txid: 'a'.repeat(64),
      vout: 2,
    });

    expect(latestTxAttempt).toMatchObject({ txInfo, txAttemptState: TxAttemptState.Replace });
  });

  it('retries completed delegate setup after reload when the vault still needs a delegate', async () => {
    const completedTxInfo = createTxInfo({
      status: TransactionStatus.Finalized,
      extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
    });
    const submittedTxInfo = createTxInfo({
      id: 2,
      extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
    });
    const submitAndWatch = vi.fn().mockResolvedValueOnce(completedTxInfo).mockResolvedValueOnce(submittedTxInfo);
    const client = runtimeClient({
      consts: {
        vaults: {
          revenueCollectionExpirationFrames: 10,
        },
      },
      query: {
        system: { account: async () => ({ data: { free: targetVaultDelegateBalance } }) },
        ticks: { genesisTicker: async () => ({ tickDurationMillis: 1_000 }) },
        vaults: {
          vaultsById: async () => getOfflineRegistry().createType<ArgonPrimitivesVault>('ArgonPrimitivesVault'),
          argonotCommitmentByVaultId: vi.fn(async () => null),
        },
      },
      tx: {
        operationalAccounts: {
          setName: vi.fn(() => ({ kind: 'set-name' })),
        },
        utility: {
          batchAll: vi.fn(() => ({ kind: 'delegate-setup' })),
        },
      },
    } as any);
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
    const myVault = new MyVault(
      Promise.resolve({
        vaultsTable: {
          get: vi.fn(async () => ({ id: 7, createdAtBlockHeight: 10 })),
        },
        transactionsTable: {
          fetchStatusHistory: vi.fn(async () => []),
        },
      } as any),
      {
        load: vi.fn(async () => undefined),
        requireRevenueHistory: vi.fn(async () => undefined),
        loadCurrentState: vi.fn(async () => undefined),
        vaultsById: { 7: { vaultId: 7, delegateAccountId: null } },
        operatorNamesByVaultId: {},
        stats: {
          synchedToFrame: 1,
          vaultsById: { 7: { vaultId: 7 } },
        },
      } as any,
      createMockWalletKeys(),
      {
        load: vi.fn(async () => undefined),
        pendingBlockTxInfosAtLoad: [],
        data: {
          txInfos: [completedTxInfo],
          txInfosByType: {
            [ExtrinsicType.VaultSetBitcoinLockDelegate]: completedTxInfo,
          },
        },
        findLatestTxAttempt: vi.fn().mockResolvedValue(undefined),
        submitAndWatch,
        createIntentForFollowOnTx: (parent: TransactionInfo) => parent.registerDeferredFollowOnTx(),
      } as any,
      {
        load: vi.fn(async () => undefined),
      } as any,
      {
        load: vi.fn(async () => undefined),
        currentFrameId: 2,
        blockWatch: {
          bestBlockHeader: { blockNumber: 1, blockHash: '0x01' },
          getApi: async () => client,
          getHeader: async () => ({ blockHash: '0x01' }),
        },
      } as any,
      {
        load: vi.fn(async () => undefined),
        data: { pendingApprovals: [] },
      } as any,
      {
        load: vi.fn(async () => undefined),
        data: {
          authorities: [],
          pendingMintingAuthorizations: [],
          pendingMintingAuthorizeTxInfosByTransferId: new Map(),
        },
      } as any,
      () => {
        throw new Error('Flexible-asset reads are not used by this fixture.');
      },
      feeWalletLink,
    );
    vi.spyOn(myVault as any, 'refreshExternalLocks').mockResolvedValue(undefined);
    vi.spyOn(myVault as any, 'buildVaultDelegateSetupTxs').mockResolvedValue([{ kind: 'setup' }]);

    myVault.data.createdVault = myVault.vaults.vaultsById[7];
    await myVault.setupVaultInviteProfile({ operatorName: 'OperatorOne', currentOperatorName: '' });
    await myVault.load(true);
    const result = await myVault.setupVaultInviteProfile({ operatorName: 'OperatorOne', currentOperatorName: '' });

    expect(result).toBe(submittedTxInfo);
    expect(submitAndWatch).toHaveBeenCalledTimes(2);

    getMainchainClient.mockRestore();
  });

  it('resumes pending operator profile setup after restart without submitting it again', async () => {
    const mainchain = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({} as any);
    const pending = createTxInfo({
      extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
    });
    const { myVault, submitAndWatch } = createVault({ txInfos: [pending] });
    const delegateAddress = await myVault.walletKeys.getVaultDelegateSigner().then(x => x.address);
    pending.tx.metadataJson = {
      vaultId: 7,
      delegateAddress,
      vaultName: 'OperatorOne',
    };
    myVault.data.createdVault = createTestVault({
      vaultId: 7,
      operatorAccountId: myVault.walletKeys.vaultingAddress,
      delegateAccountId: null,
    });

    const result = await myVault.setupVaultInviteProfile({ operatorName: 'OperatorOne', currentOperatorName: '' });

    expect(result).toBe(pending);
    expect(submitAndWatch).not.toHaveBeenCalled();
    mainchain.mockRestore();
  });

  it('does not resubmit a finalized operator profile already reflected in profile state', async () => {
    const finalized = createTxInfo({
      extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
      status: TransactionStatus.Finalized,
    });
    const { myVault, submitAndWatch } = createVault({ txInfos: [finalized] });
    const delegateAddress = await myVault.walletKeys.getVaultDelegateSigner().then(x => x.address);
    finalized.tx.metadataJson = {
      vaultId: 7,
      delegateAddress,
      vaultName: 'OperatorOne',
    };
    const createdVault = createTestVault({
      vaultId: 7,
      operatorAccountId: myVault.walletKeys.vaultingAddress,
      delegateAccountId: delegateAddress,
    });
    myVault.data.createdVault = createdVault;
    vi.spyOn(myVault as any, 'buildVaultDelegateSetupTxs').mockResolvedValue([]);
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({
      query: { system: { account: async () => ({ data: { free: targetVaultDelegateBalance } }) } },
    } as any);

    const result = await myVault.setupVaultInviteProfile({
      operatorName: 'OperatorOne',
      currentOperatorName: 'OperatorOne',
    });

    expect(result).toBeUndefined();
    expect(submitAndWatch).not.toHaveBeenCalled();

    getMainchainClient.mockRestore();
  });

  it('batches an operational profile name with vault delegate setup', async () => {
    const submittedTxInfo = createTxInfo({
      extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
    });
    const setName = vi.fn(name => ({ kind: 'set-operational-name', name }));
    const batchAll = vi.fn(txs => ({ kind: 'batch', txs }));
    const client = {
      query: { system: { account: async () => ({ data: { free: targetVaultDelegateBalance } }) } },
      tx: {
        operationalAccounts: { setName },
        utility: { batchAll },
      },
    };
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
    const { myVault, submitAndWatch } = createVault({
      submitAndWatch: vi.fn().mockResolvedValue(submittedTxInfo),
    });
    const signer = await myVault.walletKeys.getVaultingSigner();
    const delegateAddress = await myVault.walletKeys.getVaultDelegateSigner().then(x => x.address);
    myVault.data.createdVault = createTestVault({
      vaultId: 7,
      operatorAccountId: signer.address,
      delegateAccountId: null,
    });
    vi.spyOn(myVault as any, 'buildVaultDelegateSetupTxs').mockResolvedValue([{ kind: 'delegate' }]);

    const result = await myVault.setupVaultInviteProfile({
      operatorName: 'OperatorOne',
      currentOperatorName: '',
    });

    expect(setName).toHaveBeenCalledWith('OperatorOne');
    expect(batchAll).toHaveBeenCalledWith([
      { kind: 'delegate' },
      { kind: 'set-operational-name', name: 'OperatorOne' },
    ]);
    expect(submitAndWatch).toHaveBeenCalledWith({
      client,
      tx: { kind: 'batch', txs: expect.any(Array) },
      txSigner: expect.objectContaining({ address: signer.address }),
      useLatestNonce: true,
      extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
      metadata: {
        vaultId: 7,
        delegateAddress,
        operatorName: 'OperatorOne',
      },
      followOnFrom: undefined,
    });
    expect(result).toBe(submittedTxInfo);

    getMainchainClient.mockRestore();
  });

  it('repairs a mismatched and underfunded vault delegate', async () => {
    const submittedTxInfo = createTxInfo({
      extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
    });
    const transferKeepAlive = vi.fn((address, amount) => ({ kind: 'fund-delegate', address, amount }));
    const setDelegateAccount = vi.fn(address => ({ kind: 'set-delegate', address }));
    const batchAll = vi.fn(txs => ({ kind: 'batch', txs }));
    const { myVault, submitAndWatch } = createVault({
      submitAndWatch: vi
        .fn()
        .mockResolvedValueOnce(submittedTxInfo)
        .mockResolvedValueOnce(createTxInfo({ id: 2, extrinsicType: ExtrinsicType.VaultTopUpBitcoinLockDelegate })),
    });
    const delegateAddress = await myVault.walletKeys.getVaultDelegateSigner().then(x => x.address);
    const client = {
      query: {
        system: {
          account: vi.fn(async address => ({
            data: { free: address === delegateAddress ? 0n : 100_000_000n },
          })),
        },
      },
      tx: {
        balances: { transferKeepAlive },
        utility: { batchAll },
        vaults: { setDelegateAccount },
      },
    };
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
    Object.assign(myVault.globalCouncil, {
      buildRegisterCouncilSignerTx: vi.fn().mockResolvedValue(undefined),
    });
    myVault.data.createdVault = {
      vaultId: 7,
      operatorAccountId: myVault.walletKeys.vaultingAddress,
      delegateAccountId: 'wrong-delegate',
    } as Vault;

    const result = await myVault.ensureVaultDelegateReady();

    expect(transferKeepAlive).toHaveBeenCalledWith(delegateAddress, targetVaultDelegateBalance);
    expect(setDelegateAccount).toHaveBeenCalledWith(delegateAddress);
    expect(batchAll).not.toHaveBeenCalled();
    expect(submitAndWatch).toHaveBeenCalledWith(
      expect.objectContaining({
        extrinsicType: ExtrinsicType.VaultTopUpBitcoinLockDelegate,
        followOnFrom: submittedTxInfo,
      }),
    );
    expect(submitAndWatch).toHaveBeenCalledWith(
      expect.objectContaining({
        txSigner: expect.objectContaining({ address: myVault.walletKeys.vaultingAddress }),
        extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
        metadata: { vaultId: 7, delegateAddress },
      }),
    );
    expect(result).toBe(submittedTxInfo);

    getMainchainClient.mockRestore();
  });

  it('tops up a matching underfunded vault delegate without registering it again', async () => {
    const submittedTxInfo = createTxInfo({
      extrinsicType: ExtrinsicType.VaultTopUpBitcoinLockDelegate,
    });
    const transferKeepAlive = vi.fn((address, amount) => ({ kind: 'fund-delegate', address, amount }));
    const setDelegateAccount = vi.fn();
    const { myVault, submitAndWatch } = createVault({
      submitAndWatch: vi.fn().mockResolvedValue(submittedTxInfo),
    });
    const delegateAddress = await myVault.walletKeys.getVaultDelegateSigner().then(x => x.address);
    const client = {
      query: {
        system: {
          account: vi.fn(async address => ({ data: { free: address === delegateAddress ? 0n : 100_000_000n } })),
        },
      },
      tx: {
        balances: { transferKeepAlive },
        vaults: { setDelegateAccount },
      },
    };
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
    Object.assign(myVault.globalCouncil, {
      buildRegisterCouncilSignerTx: vi.fn().mockResolvedValue(undefined),
    });
    myVault.data.createdVault = {
      vaultId: 7,
      operatorAccountId: myVault.walletKeys.vaultingAddress,
      delegateAccountId: delegateAddress,
    } as Vault;

    const result = await myVault.ensureVaultDelegateReady();

    expect(transferKeepAlive).toHaveBeenCalledWith(delegateAddress, targetVaultDelegateBalance);
    expect(setDelegateAccount).not.toHaveBeenCalled();
    expect(submitAndWatch).toHaveBeenCalledWith(
      expect.objectContaining({
        tx: { kind: 'fund-delegate', address: delegateAddress, amount: targetVaultDelegateBalance },
        txSigner: expect.objectContaining({ address: myVault.walletKeys.vaultingAddress }),
        extrinsicType: ExtrinsicType.VaultTopUpBitcoinLockDelegate,
        metadata: { vaultId: 7, delegateAddress },
      }),
    );
    expect(result).toBe(submittedTxInfo);

    getMainchainClient.mockRestore();
  });

  it.each([false, true])(
    'resumes pending delegate setup without duplicate funding (association parent: %s)',
    async associationParent => {
      const pendingTopUp = createTxInfo({
        id: 44,
        extrinsicType: ExtrinsicType.VaultTopUpBitcoinLockDelegate,
        status: TransactionStatus.Submitted,
        submittedAtBlockHeight: 100,
      });
      const transferKeepAlive = vi.fn((address, amount) => ({ kind: 'fund-delegate', address, amount }));
      const attempts = [pendingTopUp];
      const { myVault, submitAndWatch } = createVault({ txInfos: attempts });
      const delegateAddress = await myVault.walletKeys.getVaultDelegateSigner().then(x => x.address);
      pendingTopUp.tx.accountAddress = myVault.walletKeys.vaultingAddress;
      pendingTopUp.tx.metadataJson = { vaultId: 7, delegateAddress };
      let root: TransactionInfo = pendingTopUp;
      if (associationParent) {
        const role = createTxInfo({
          id: 43,
          accountAddress: pendingTopUp.tx.accountAddress,
          extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
          metadataJson: { vaultId: 7, delegateAddress },
          followOnTxId: pendingTopUp.tx.id,
        });
        root = createTxInfo({
          id: 42,
          accountAddress: pendingTopUp.tx.accountAddress,
          extrinsicType: ExtrinsicType.AccountSecurityLinkFeeWallets,
          metadataJson: { group: pendingTopUp.tx.accountAddress, feeWallets: [delegateAddress] },
          followOnTxId: role.tx.id,
        });
        root.registerDeferredFollowOnTx().resolve(role);
        role.registerDeferredFollowOnTx().resolve(pendingTopUp);
        attempts.push(root, role);
      }
      const client = {
        query: {
          system: {
            account: vi.fn(async () => ({ data: { free: 0n } })),
          },
        },
        tx: {
          balances: { transferKeepAlive },
        },
      };
      const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
      Object.assign(myVault.globalCouncil, {
        buildRegisterCouncilSignerTx: vi.fn().mockResolvedValue(undefined),
      });
      myVault.data.createdVault = {
        vaultId: 7,
        operatorAccountId: myVault.walletKeys.vaultingAddress,
        delegateAccountId: delegateAddress,
      } as Vault;

      const result = await myVault.ensureVaultDelegateReady();

      expect(transferKeepAlive).not.toHaveBeenCalled();
      expect(submitAndWatch).not.toHaveBeenCalled();
      expect(result).toBe(root);

      getMainchainClient.mockRestore();
    },
  );

  it('prepares flexible assets with the current runtime calls', async () => {
    const submittedTx = createTxInfo({ extrinsicType: ExtrinsicType.VaultSetFlexibleAssets }).tx;
    const submittedTxInfo = new TransactionInfo({
      tx: submittedTx,
      txResult: new AppsCore.TxResult({
        signedHash: submittedTx.extrinsicHash,
        method: {},
        submittedTime: submittedTx.submittedAtTime,
        submittedAtBlockNumber: submittedTx.submittedAtBlockHeight,
        accountAddress: submittedTx.accountAddress,
        nonce: 0,
      }),
    });
    const affordability = vi
      .spyOn(AppsCore.TxSubmitter.prototype, 'canAfford')
      .mockResolvedValue({ availableBalance: 1_000n, canAfford: true, txFee: 1n });
    const batchAll = vi.fn(txs => ({ kind: 'batch', txs }));
    const setFlexible = vi.fn((lockId, isFlexible) => ({ kind: 'bitcoin', lockId, isFlexible }));
    const setBondLotFlexible = vi.fn((bondLotId, isFlexible) => ({ kind: 'bond', bondLotId, isFlexible }));
    const client = {
      query: {
        bitcoinLocks: { lockReleaseRequestsById: vi.fn(async () => null) },
      },
      tx: {
        utility: { batchAll },
        bitcoinLocks: { setFlexible },
        treasury: { setBondLotFlexible },
      },
    };
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
    const { myVault, submitAndWatch } = createVault({
      submitAndWatch: vi.fn().mockResolvedValue(submittedTxInfo),
    });
    const signer = await myVault.walletKeys.getVaultingSigner();
    myVault.data.createdVault = createTestVault({
      vaultId: 7,
      operatorAccountId: signer.address,
      delegateAccountId: null,
    });

    const result = await myVault.setFlexibleAssets({
      bitcoinChanges: [
        {
          lock: createCurrentLock({
            lockId: 11,
            vaultId: 7,
            securitizationCoverageMicrogons: 1_000n,
            ownerAccount: signer.address,
          }),
          isFlexible: true,
        },
      ],
      bondChanges: [
        {
          lot: {
            id: 22,
            vaultId: 7,
            owner: signer.address,
            isOwn: true,
            programType: 'Vault',
            isReleasing: false,
          },
          isFlexible: true,
        },
      ],
    });

    expect(result).toBe(submittedTxInfo);
    expect(batchAll).toHaveBeenCalledWith([
      { kind: 'bitcoin', lockId: 11, isFlexible: true },
      { kind: 'bond', bondLotId: 22, isFlexible: true },
    ]);
    expect(submitAndWatch).toHaveBeenCalledWith(
      expect.objectContaining({
        extrinsicType: ExtrinsicType.VaultSetFlexibleAssets,
      }),
    );

    affordability.mockRestore();
    getMainchainClient.mockRestore();
  });

  it('rejects stale invite collateral before any wallet association', async () => {
    const registry = getOfflineRegistry();
    const calls = decorateExtrinsics(registry, registry.metadata, 15);
    const client = runtimeClient({
      registry,
      query: {
        bitcoinLocks: {
          lockReleaseRequestsById: async () =>
            registry.createType('Option<PalletBitcoinLocksLockReleaseRequest>', { toScriptPubkey: '0x01' }),
        },
      },
      tx: {
        accountSecurity: { linkAccounts: calls.accountSecurity.linkAccounts },
        vaults: {
          setDelegateAccount: (...args: Parameters<typeof calls.vaults.setDelegateAccount>) =>
            registry.createType('Extrinsic', calls.vaults.setDelegateAccount(...args)),
        },
      },
    });
    const getClient = vi
      .spyOn(mainchainStore, 'getMainchainClient')
      .mockResolvedValue(client as unknown as AppsCore.ArgonClient);
    const association = vi
      .spyOn(feeWalletLink, 'ensure')
      .mockRejectedValue(new Error('Unexpected association side effect'));
    const { myVault, globalCouncil } = createVault();
    Object.assign(globalCouncil, { buildRegisterCouncilSignerTx: async () => undefined });
    const signer = await myVault.walletKeys.getVaultingSigner();
    myVault.data.createdVault = createTestVault({
      vaultId: 7,
      operatorAccountId: signer.address,
      delegateAccountId: null,
    });
    try {
      await expect(
        myVault.prepareMemberInvite({
          operatorName: 'OperatorOne',
          bondChanges: [],
          bitcoinChanges: [
            {
              lock: createCurrentLock({ lockId: 11, vaultId: 7, ownerAccount: signer.address }),
              isFlexible: true,
            },
          ],
        }),
      ).rejects.toThrow('This Bitcoin lock is no longer eligible');
    } finally {
      getClient.mockRestore();
      association.mockRestore();
    }
  });

  it.each(['pending', 'replacement', 'failed'] as const)(
    'handles the association before submitting the delegate role (%s)',
    async state => {
      const registry = getOfflineRegistry();
      const calls = decorateExtrinsics(registry, registry.metadata, 15);
      const configured = createTxInfo({ id: 2, extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate });
      const pending = createTxInfo({
        extrinsicType: ExtrinsicType.AccountSecurityLinkFeeWallets,
      }) as TransactionInfo<FeeWalletLinkMetadata>;
      const completion = pending.createPostProcessor();
      const attempts: TransactionInfo[] = [pending];
      const { myVault, globalCouncil, submitAndWatch } = createVault({
        txInfos: attempts,
        submitAndWatch: vi.fn().mockResolvedValue(configured),
      });
      const delegate = await myVault.walletKeys.getVaultDelegateSigner();
      pending.tx.accountAddress = myVault.walletKeys.defaultArgonAddress;
      pending.tx.metadataJson = { group: myVault.walletKeys.defaultArgonAddress, feeWallets: [delegate.address] };
      if (state === 'replacement') {
        const failed = createTxInfo({
          id: 0,
          extrinsicType: ExtrinsicType.AccountSecurityLinkFeeWallets,
          accountAddress: pending.tx.accountAddress,
          metadataJson: pending.tx.metadataJson,
          followOnTxId: pending.tx.id,
          status: TransactionStatus.Error,
          submissionErrorJson: { message: 'The first association attempt expired.' },
        });
        attempts.push(failed);
      }
      if (state === 'failed') {
        pending.tx.status = TransactionStatus.Error;
        pending.txResult.submissionError = new Error('Wallet association was rejected.');
        pending.tx.submissionErrorJson = { message: 'Wallet association was rejected.' };
      }
      myVault.data.createdVault = createTestVault({
        vaultId: 7,
        operatorAccountId: myVault.walletKeys.vaultingAddress,
        delegateAccountId: null,
      });
      Object.assign(globalCouncil, { buildRegisterCouncilSignerTx: async () => undefined });
      const client = runtimeClient({
        registry,
        query: { system: { account: async () => ({ data: { free: targetVaultDelegateBalance } }) } },
        tx: {
          accountSecurity: { linkAccounts: calls.accountSecurity.linkAccounts },
          vaults: {
            setDelegateAccount: (...args: Parameters<typeof calls.vaults.setDelegateAccount>) =>
              registry.createType('Extrinsic', calls.vaults.setDelegateAccount(...args)),
          },
        },
      });
      const getClient = vi
        .spyOn(mainchainStore, 'getMainchainClient')
        .mockResolvedValue(client as unknown as AppsCore.ArgonClient);
      const association = vi.spyOn(feeWalletLink, 'ensure').mockResolvedValue(pending);
      try {
        if (state === 'failed') {
          await expect(myVault.ensureVaultDelegateReady()).rejects.toThrow('Wallet association was rejected.');
          expect(submitAndWatch).not.toHaveBeenCalled();
          return;
        }

        const preparation = myVault.ensureVaultDelegateReady();
        await vi.waitFor(() => expect(submitAndWatch).toHaveBeenCalled(), { timeout: 500 });
        const result = await preparation;
        expect(result?.tx.extrinsicType).toBe(ExtrinsicType.VaultSetBitcoinLockDelegate);
        expect(pending.hasPendingPostProcessing).toBe(true);
        expect(pending.tx.isFinalized).toBe(false);
        const submitted = submitAndWatch.mock.calls[0][0];
        expect(submitted.followOnFrom).toBe(pending);
        const command = submitted.tx as SubmittableExtrinsic;
        expect(command.method.section).toBe('vaults');
        expect(command.method.method).toBe('setDelegateAccount');
        expect(command.method.args[0].toString()).toBe(delegate.address);
        expect(association).toHaveBeenCalledTimes(1);
      } finally {
        completion.resolve();
        getClient.mockRestore();
        association.mockRestore();
      }
    },
  );

  it('does not submit an empty member invite setup batch', async () => {
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({
      query: { system: { account: async () => ({ data: { free: targetVaultDelegateBalance } }) } },
    } as any);
    const { myVault, submitAndWatch } = createVault();
    myVault.data.createdVault = { vaultId: 7 } as Vault;
    vi.spyOn(myVault as any, 'buildVaultDelegateSetupTxs').mockResolvedValue([]);

    const result = await myVault.prepareMemberInvite({
      operatorName: 'OperatorOne',
      bitcoinChanges: [],
      bondChanges: [],
    });

    expect(result).toBeUndefined();
    expect(submitAndWatch).not.toHaveBeenCalled();

    getMainchainClient.mockRestore();
  });

  it.each(['success', 'failure', 'registration-race', 'unfinalized-registration'] as const)(
    'continues account setup after another signer’s association (%s)',
    async outcome => {
      const walletKeys = createMockWalletKeys('//PendingAssociation');
      const delegate = await walletKeys.getVaultDelegateSigner();
      const feeWallets = await Promise.all([
        walletKeys.getOperationalSigner(),
        walletKeys.getMiningBotSigner(),
        walletKeys.getVaultDelegateSigner(),
        walletKeys.getMiningBidProxySigner(),
      ]);
      const pending = createTxInfo({
        accountAddress: walletKeys.miningBotAddress,
        extrinsicType: ExtrinsicType.AccountSecurityLinkFeeWallets,
        metadataJson: { group: walletKeys.defaultArgonAddress, feeWallets: feeWallets.map(wallet => wallet.address) },
      });
      const completion = pending.createPostProcessor();
      const configured = createTxInfo({ id: 2, extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate });
      const submitAndWatch = vi.fn(async (_args: Parameters<TransactionTracker['submitAndWatch']>[0]) => configured);
      const tracker = {
        load: async () => undefined,
        pendingBlockTxInfosAtLoad: [],
        data: { txInfos: [pending] },
        submitAndWatch,
        findLatestTxAttempt: async () => undefined,
        createIntentForFollowOnTx: (parent: TransactionInfo) => parent.registerDeferredFollowOnTx(),
      } as unknown as TransactionTracker;
      const registry = getOfflineRegistry();
      const calls = decorateExtrinsics(registry, registry.metadata, 15);
      const operator = registry.createType('Option<PalletOperationalAccountsOperationalAccount>', {
        vaultAccount: walletKeys.defaultArgonAddress,
        miningAccount: walletKeys.miningBotAddress,
      });
      let isRegistered = outcome !== 'registration-race';
      let associationFinalized = false;
      const client = runtimeClient({
        registry,
        tx: {
          accountSecurity: { linkAccounts: calls.accountSecurity.linkAccounts },
          vaults: {
            setDelegateAccount: (...args: Parameters<typeof calls.vaults.setDelegateAccount>) =>
              registry.createType('Extrinsic', calls.vaults.setDelegateAccount(...args)),
          },
        },
        query: {
          accountSecurity: {
            managedWalletOwnerByAccount: async () => {
              if (associationFinalized) return walletKeys.defaultArgonAddress;
              return null;
            },
          },
          system: { account: async () => ({ data: { free: targetVaultDelegateBalance } }) },
          operationalAccounts: {
            operationalAccounts: async (address: string) => {
              if (isRegistered && address === walletKeys.operationalAddress) return operator;
              return null;
            },
            operationalAccountBySubAccount: async () => null,
          },
        },
      }) as unknown as AppsCore.ArgonClient;
      let finalizedClient = client;
      if (outcome === 'unfinalized-registration') {
        finalizedClient = runtimeClient({
          registry,
          query: {
            operationalAccounts: { operationalAccounts: async () => null },
          },
        }) as unknown as AppsCore.ArgonClient;
      }
      const getFinalized = vi.spyOn(mainchainStore, 'getFinalizedClient').mockResolvedValue(finalizedClient);
      const getClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client);
      try {
        const linking = new LinkFeeWallets(walletKeys, tracker);
        const { myVault, globalCouncil } = createVault({
          walletKeys,
          transactionTracker: tracker,
          linkFeeWallets: linking,
        });
        Object.assign(globalCouncil, { buildRegisterCouncilSignerTx: async () => undefined });
        myVault.data.createdVault = createTestVault({
          vaultId: 7,
          operatorAccountId: walletKeys.vaultingAddress,
          delegateAccountId: null,
        });
        const announced: TransactionInfo[] = [];
        const onTransaction = (info: TransactionInfo) => {
          announced.push(info);
        };
        let preparation: Promise<TransactionInfo | undefined>;
        if (outcome === 'registration-race' || outcome === 'unfinalized-registration') {
          preparation = ensureOperationalAccountRegistered({
            client,
            walletKeys,
            transactionTracker: tracker,
            linkFeeWallets: linking,
            availableMicrogons: 0n,
            accessProof: async () => {
              if (outcome === 'unfinalized-registration')
                throw new Error('An existing registration must not fetch another invite.');
              isRegistered = true;
              return null;
            },
            onTransaction,
          });
        } else {
          preparation = myVault.ensureVaultDelegateReady({ onTransaction });
        }
        void preparation.catch(() => undefined);
        if (outcome === 'unfinalized-registration') {
          await expect(preparation).rejects.toThrow(
            'Your Operations registration is still confirming. Try Again shortly.',
          );
          expect(announced).toEqual([]);
          expect(submitAndWatch).not.toHaveBeenCalled();
          return;
        }
        await vi.waitFor(() => expect(announced).toEqual([pending]), { timeout: 500 });
        expect(pending.hasPendingPostProcessing).toBe(true);
        expect(pending.tx.isFinalized).toBe(false);
        expect(submitAndWatch).not.toHaveBeenCalled();

        // Mining can reuse its own nonce lane while the vault caller waits outside the shared queue.
        let reused: TransactionInfo | undefined;
        const reuse = linking
          .ensure({ client, feeWallets: [delegate], txSigner: await walletKeys.getMiningBotSigner() })
          .then(info => {
            reused = info;
          });
        await vi.waitFor(() => expect(reused).toBe(pending), { timeout: 500 });
        await reuse;

        if (outcome === 'failure') {
          pending.txResult.submissionError = new Error('The association failed on Argon.');
          completion.reject(pending.txResult.submissionError);
          await expect(preparation).rejects.toThrow('The association failed on Argon.');
          expect(submitAndWatch).not.toHaveBeenCalled();
          return;
        }

        associationFinalized = true;
        pending.tx.isFinalized = true;
        pending.tx.status = TransactionStatus.Finalized;
        completion.resolve();
        if (outcome === 'registration-race') {
          expect(await preparation).toBeUndefined();
          expect(submitAndWatch).not.toHaveBeenCalled();
          return;
        }
        expect(await preparation).toBe(configured);
        const command = submitAndWatch.mock.calls[0][0].tx;
        expect(command.method.section).toBe('vaults');
        expect(command.method.method).toBe('setDelegateAccount');
        expect(command.method.args[0].toString()).toBe(delegate.address);
        expect(submitAndWatch).toHaveBeenCalledTimes(1);
        await expect(
          ensureOperationalAccountRegistered({
            client,
            walletKeys,
            transactionTracker: tracker,
            linkFeeWallets: linking,
            availableMicrogons: 0n,
            accessProof: async () => {
              throw new Error('The upstream operator is unavailable.');
            },
          }),
        ).resolves.toBeUndefined();
        expect(submitAndWatch).toHaveBeenCalledTimes(1);
      } finally {
        completion.resolve();
        getFinalized.mockRestore();
        getClient.mockRestore();
      }
    },
  );

  it.each([true, false])('loads independently of Bitcoin Lock readiness (owns vault: %s)', async ownsVault => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const rawVault = getOfflineRegistry().createType<ArgonPrimitivesVault>('ArgonPrimitivesVault', {
      operatorAccountId: walletKeys.vaultingAddress,
    });
    if (ownsVault) {
      await db.vaultsTable.insert({
        id: 7,
        createdAtBlockHeight: 10,
        hdPath: "m/84'/0'/0'",
        operationalFeeMicrogons: 0n,
        isClosed: false,
      });
    }
    let resolveGlobalCouncilLoad!: () => void;
    let resolveMintingAuthoritiesLoad!: () => void;

    const globalCouncilLoad = new Promise<void>(resolve => {
      resolveGlobalCouncilLoad = resolve;
    });
    const mintingAuthoritiesLoad = new Promise<void>(resolve => {
      resolveMintingAuthoritiesLoad = resolve;
    });
    let historyUnavailable = ownsVault;
    const client = runtimeClient({
      consts: {
        vaults: {
          revenueCollectionExpirationFrames: 10,
        },
      },
      query: {
        ticks: { genesisTicker: async () => ({ tickDurationMillis: 1_000 }) },
        treasury: {},
        vaults: {
          revenuePerFrameByVault: {
            entries: async () => {
              if (historyUnavailable) throw new Error('History temporarily unavailable');
              return [
                [
                  { args: [7] },
                  toPlain(
                    getOfflineRegistry().createType('Vec<PalletVaultsVaultFrameRevenue>', [
                      { frameId: 1, bitcoinLockFeeRevenue: 25n, securitization: 1_000n },
                    ]),
                  ),
                ],
              ];
            },
          },
          vaultsById: Object.assign(async () => rawVault, {
            entries: async () => {
              if (!ownsVault) return [];
              return [[{ args: [7] }, rawVault]];
            },
          }),
          argonotSecuritizationByVaultId: vi.fn(async () => ({
            heldMicronots: 25n,
            committedMicronots: 0n,
            encumberedMicronots: 10n,
          })),
        },
      },
    } as any);
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
    const clients = {
      events: AppsCore.createTypedEventEmitter(),
      get: async () => client,
    } as unknown as AppsCore.MainchainClients;
    const getClients = vi.spyOn(mainchainStore, 'getMainchainClients').mockReturnValue(clients);
    const frames = {
      load: vi.fn(async () => undefined),
      currentFrameId: 40,
      getForTick: () => 0,
      getForBlock: async () => 2,
      getFrameDate: (frameId: number) => new Date(frameId * 60_000),
      frameIds: [2],
      framesById: { 2: { firstBlockHash: '0x01' } },
      getFrameStart: async () => ({
        frame: { firstBlockSpecVersion: 161, firstBlockNumber: 1, firstBlockHash: '0x01', firstBlockTick: 1 },
        api: client,
      }),
      blockWatch: {
        bestBlockHeader: { blockNumber: 1, blockHash: '0x01' },
        finalizedBlockHeader: { blockNumber: 1, blockHash: '0x01' },
        getApi: async () => client,
        getFinalizedApi: async () => client,
        getLatestFinalizedSnapshot: async () => ({ block: { blockNumber: 1, blockHash: '0x01' }, api: client }),
        getHeader: async () => ({ blockHash: '0x01' }),
        events: AppsCore.createTypedEventEmitter(),
      },
    } as unknown as MiningFrames;
    let storedStats = AppsCore.JsonExt.stringify({
      formatVersion: AppsCore.VAULT_STATS_FORMAT_VERSION,
      synchedToFrame: 39,
      // The recent snapshot is current, but the owned vault's earnings are missing.
      ...(ownsVault ? { revenueBackfill: { nextFrame: 2, throughFrame: 2 } } : {}),
      networkPoolsByFrame: { 1: { auctionPoolMicrogons: 0n, includesBondPayments: false } },
      argonotStakingByFrame: [],
      vaultsById: {},
    });
    const vaults = new AppVaults('localnet', {} as AppsCore.Currency, frames, {
      read: async () => storedStats,
      write: async data => {
        storedStats = data;
      },
    });
    const myVault = new MyVault(
      Promise.resolve(db),
      vaults,
      walletKeys,
      {
        load: vi.fn(async () => undefined),
        pendingBlockTxInfosAtLoad: [],
        data: { txInfos: [], txInfosByType: {} },
      } as any,
      {
        load: vi.fn(() => new Promise<void>(() => undefined)),
      } as any,
      frames,
      {
        load: vi.fn(() => globalCouncilLoad),
        data: { pendingApprovals: [] },
      } as any,
      {
        load: vi.fn(() => mintingAuthoritiesLoad),
        data: {
          authorities: [],
          pendingMintingAuthorizations: [],
          pendingMintingAuthorizeTxInfosByTransferId: new Map(),
        },
      } as any,
      () => {
        throw new Error('Flexible-asset reads are not used by this fixture.');
      },
      feeWalletLink,
    );

    vi.spyOn(myVault as any, 'refreshExternalLocks').mockResolvedValue(undefined);

    const loadPromise = myVault.load();
    let isResolved = false;
    void loadPromise.then(
      () => {
        isResolved = true;
      },
      () => undefined,
    );

    await vi.waitFor(() => {
      expect(myVault.data.isLoaded).toBe(true);
    });
    if (ownsVault) {
      expect(myVault.data.argonotCommitment).toEqual({
        heldMicronots: 25n,
        committedMicronots: 0n,
        encumberedMicronots: 10n,
      });
      expect(myVault.data.createdVault?.vaultId).toBe(7);
      expect(vaults.stats?.synchedToFrame).toBe(39);
    } else {
      expect(myVault.data.createdVault).toBeNull();
      expect(myVault.data.stats).toBeNull();
      expect(vaults.stats).toBeUndefined();
    }
    expect(isResolved).toBe(false);

    resolveGlobalCouncilLoad();
    resolveMintingAuthoritiesLoad();
    await loadPromise;

    expect(isResolved).toBe(true);
    if (ownsVault) {
      expect(vaults.stats?.vaultsById[7]?.changesByFrame).toEqual([]);
      historyUnavailable = false;
      frames.blockWatch.events.emit('finalized', [
        { frameId: 40, blockNumber: 2, blockHash: '0x02' } as AppsCore.IBlockHeaderInfo,
      ]);
      await vi.waitFor(() =>
        expect(vaults.stats?.vaultsById[7]?.changesByFrame[0]).toMatchObject({ frameId: 1, bitcoinFeeRevenue: 25n }),
      );
      expect(vaults.stats?.revenueBackfill).toBeUndefined();
      expect(
        AppsCore.JsonExt.parse<AppsCore.IAllVaultStats>(storedStats).vaultsById[7].changesByFrame[0].bitcoinFeeRevenue,
      ).toBe(25n);
    }

    if (!ownsVault) {
      await myVault.recordVault({
        vault: await Vault.get(client as AppsCore.ArgonCurrentQueryClient, 7),
        createBlockNumber: 10,
        txFee: 0n,
        masterXpubPath: "m/84'/0'/0'",
      });
      await myVault.updateRevenueStats([]);
      expect(vaults.stats?.synchedToFrame).toBe(39);
      expect(AppsCore.JsonExt.parse<AppsCore.IAllVaultStats>(storedStats).synchedToFrame).toBe(39);
      expect((await db.vaultsTable.get())?.id).toBe(7);
      expect(myVault.data.stats).not.toBeNull();
    }

    getMainchainClient.mockRestore();
    getClients.mockRestore();
    await db.close();
  });

  it('records command capital at its block without replacing newer current withdrawals', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const registry = getOfflineRegistry();
    const olderVault = registry.createType<ArgonPrimitivesVault>('ArgonPrimitivesVault', {
      operatorAccountId: walletKeys.vaultingAddress,
      securitization: 900n,
      securitizationTarget: 700n,
      securitizationReleaseSchedule: {
        100: { lockedCommitments: 0n, relockableCommitments: 0n, argonWithdrawals: 200n, argonotWithdrawals: 400n },
      },
    });
    const currentVault = registry.createType<ArgonPrimitivesVault>('ArgonPrimitivesVault', {
      operatorAccountId: walletKeys.vaultingAddress,
      securitization: 900n,
      securitizationTarget: 900n,
      securitizationReleaseSchedule: {},
    });
    const commandApi = {
      consts: { vaults: { securitizationExitNoticeBlocks: 52_560 } },
      query: {
        system: { number: async () => 55 },
        ticks: { genesisTicker: async () => ({ tickDurationMillis: 1_000 }) },
        vaults: { vaultsById: async () => olderVault },
      },
    };
    const currentApi = {
      ...commandApi,
      query: {
        ...commandApi.query,
        vaults: {
          vaultsById: async () => currentVault,
          argonotSecuritizationByVaultId: async () => ({
            heldMicronots: 2_000n,
            committedMicronots: 2_000n,
            encumberedMicronots: 100n,
          }),
        },
      },
    };
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({
      at: async () => commandApi,
    } as any);
    const headerByHeight: Record<number, string> = { 56: '0x56', 57: '0x57', 58: '0x58' };
    const { myVault, blockWatch } = createVault({ db, walletKeys, finalizedApi: currentApi, headerByHeight });
    blockWatch.bestBlockHeader = { blockNumber: 56, blockHash: '0x56' };
    myVault.data.metadata = { id: 7 } as any;
    myVault.data.isLoaded = true;
    myVault.data.createdVault = new Vault(
      7,
      toPlain(currentVault) as ConstructorParameters<typeof Vault>[1],
      1_000,
      52_560,
    );
    myVault.vaults.vaultsById[7] = myVault.createdVault!;
    myVault.data.argonotCommitment = { heldMicronots: 2_000n, committedMicronots: 2_000n, encumberedMicronots: 100n };

    const txInfo = {
      tx: { blockHeight: 55, blockHash: '0x55', blockExtrinsicIndex: 2 },
      txResult: { waitForFinalizedBlock: Promise.resolve(new Uint8Array([0xfa])) },
    } as any;
    await myVault.recordFinalizedVaultCapital(txInfo);

    expect(myVault.createdVault?.securitizationTarget).toBe(900n);
    expect(myVault.createdVault?.securitizationReleaseSchedule.size).toBe(0);
    expect(myVault.argonotSecuritizationTarget).toBe(2_000n);
    expect(myVault.vaults.vaultsById[7]).toBe(myVault.createdVault);
    expect(await db.vaultCapitalHistoryTable.fetchAll(walletKeys.defaultArgonAddress, 7)).toEqual([
      expect.objectContaining({
        eventType: 'modified',
        securitization: 900n,
        securitizationTarget: 700n,
        blockHash: '0xfa',
        extrinsicIndex: 2,
      }),
    ]);

    let rejectCurrentRead!: (error: Error) => void;
    const pendingRead = new Promise<typeof currentVault>((_, reject) => {
      rejectCurrentRead = reject;
    });
    currentApi.query.vaults.vaultsById = () => pendingRead;
    const retry = myVault.recordFinalizedVaultCapital(txInfo);
    await vi.waitFor(() => expect(blockWatch.getApi).toHaveBeenCalledTimes(2));
    rejectCurrentRead(new Error('current state temporarily unavailable'));
    await expect(retry).rejects.toThrow('current state temporarily unavailable');
    expect(myVault.createdVault?.securitizationReleaseSchedule.size).toBe(0);
    expect(myVault.data.argonotCommitment.heldMicronots).toBe(2_000n);
    currentApi.query.vaults.vaultsById = async () => currentVault;
    await myVault.recordFinalizedVaultCapital(txInfo);
    expect(await db.vaultCapitalHistoryTable.fetchAll(walletKeys.defaultArgonAddress, 7)).toHaveLength(1);
    expect(myVault.argonotSecuritizationTarget).toBe(2_000n);

    let finishOlderRead!: (vault: typeof currentVault) => void;
    const olderRead = new Promise<typeof currentVault>(resolve => {
      finishOlderRead = resolve;
    });
    blockWatch.getApi.mockResolvedValueOnce({
      ...currentApi,
      query: { ...currentApi.query, vaults: { ...currentApi.query.vaults, vaultsById: () => olderRead } },
    });
    const movedHead = myVault.recordFinalizedVaultCapital(txInfo);
    await vi.waitFor(() => expect(blockWatch.getApi).toHaveBeenCalledTimes(4));
    headerByHeight[56] = '0xfork56';
    blockWatch.bestBlockHeader = { blockNumber: 57, blockHash: '0x57' };
    finishOlderRead(olderVault);
    await movedHead;
    expect(myVault.createdVault?.securitizationReleaseSchedule.size).toBe(0);
    expect(myVault.argonotSecuritizationTarget).toBe(2_000n);
    expect(blockWatch.getApi.mock.calls.at(-1)).toEqual([blockWatch.bestBlockHeader]);

    let finishSupersededRead!: (vault: typeof olderVault) => void;
    const supersededRead = new Promise<typeof olderVault>(resolve => {
      finishSupersededRead = resolve;
    });
    blockWatch.getApi.mockResolvedValueOnce({
      ...currentApi,
      query: { ...currentApi.query, vaults: { ...currentApi.query.vaults, vaultsById: () => supersededRead } },
    });
    const supersededRefresh = myVault.recordFinalizedVaultCapital(txInfo);
    await vi.waitFor(() => expect(blockWatch.getApi).toHaveBeenCalledTimes(6));
    blockWatch.bestBlockHeader = { blockNumber: 58, blockHash: '0x58' };
    await myVault.recordFinalizedVaultCapital(txInfo);
    const revision = myVault.data.financialRevision;
    finishSupersededRead(olderVault);
    await supersededRefresh;

    expect(myVault.createdVault?.securitizationTarget).toBe(900n);
    expect(myVault.createdVault?.securitizationReleaseSchedule.size).toBe(0);
    expect(myVault.argonotSecuritizationTarget).toBe(2_000n);
    expect(myVault.data.financialRevision).toBe(revision);

    blockWatch.getApi.mockImplementation(async () => {
      const blockNumber = blockWatch.bestBlockHeader.blockNumber + 1;
      const blockHash = `0x${blockNumber.toString(16)}`;
      headerByHeight[blockNumber] = blockHash;
      blockWatch.bestBlockHeader = { blockNumber, blockHash };
      return currentApi;
    });
    await expect(myVault.recordFinalizedVaultCapital(txInfo)).resolves.toBeUndefined();
    expect(myVault.createdVault?.securitizationTarget).toBe(900n);
    expect(myVault.argonotSecuritizationTarget).toBe(2_000n);
    expect(myVault.vaults.vaultsById[7]).toBe(myVault.createdVault);
    getMainchainClient.mockRestore();
  });

  it('records a created vault against the finalized block after re-inclusion', async () => {
    const capitalInsert = vi.fn(async () => undefined);
    const metadataInsert = vi.fn(async () => ({ id: 7 }));
    const finalizedBlockHash = new Uint8Array([0xfa]);
    const vault = {
      vaultId: 7,
      securitization: 4_000n,
    } as Vault;
    const postProcessor = { resolve: vi.fn(), reject: vi.fn() };
    const txInfo = {
      tx: {
        blockHash: '0xstale',
        blockExtrinsicIndex: 5,
        metadataJson: { masterXpubPath: '//vault' },
      },
      txResult: {
        waitForFinalizedBlock: Promise.resolve(finalizedBlockHash),
        events: [{ section: 'vaults', method: 'VaultCreated', data: { vaultId: 7 } }],
        finalFee: 10n,
      },
      createPostProcessor: vi.fn(() => postProcessor),
    } as unknown as TransactionInfo<{ masterXpubPath: string }>;
    const api = {
      query: {
        system: { number: vi.fn(async () => 55) },
        vaults: { argonotSecuritizationByVaultId: async () => null },
      },
    };
    const client = {
      at: vi.fn(async () => api),
      events: {
        vaults: {
          VaultCreated: { is: vi.fn(() => true) },
        },
      },
    };
    const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
    const getVault = vi.spyOn(AppsCore.Vault, 'get').mockResolvedValue(vault);
    const { myVault } = createVault({
      db: {
        vaultsTable: { insert: metadataInsert },
        vaultCapitalHistoryTable: { insert: capitalInsert },
      },
    });

    await (myVault as unknown as IMyVaultTestTarget).onVaultCreated(txInfo);

    expect(capitalInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'created',
        blockHash: '0xfa',
      }),
    );
    getVault.mockRestore();
    getMainchainClient.mockRestore();
  });

  it('does not fail a finalized vault transaction when financial history cannot be recorded', async () => {
    const getMainchainClient = vi
      .spyOn(mainchainStore, 'getMainchainClient')
      .mockRejectedValue(new Error('archive unavailable'));
    const { myVault } = createVault({
      finalizedApi: {
        consts: { vaults: { securitizationExitNoticeBlocks: 52_560 } },
        query: {
          ticks: { genesisTicker: async () => ({ tickDurationMillis: 1_000 }) },
          vaults: {
            vaultsById: async () => getOfflineRegistry().createType<ArgonPrimitivesVault>('ArgonPrimitivesVault'),
            argonotSecuritizationByVaultId: async () => null,
          },
        },
      },
    });
    myVault.data.metadata = { id: 7 } as any;

    await expect(
      myVault.recordFinalizedVaultCapital({
        tx: {},
        txResult: { waitForFinalizedBlock: Promise.resolve(new Uint8Array()) },
      } as any),
    ).resolves.toBeUndefined();
    expect(myVault.createdVault?.vaultId).toBe(7);

    getMainchainClient.mockRestore();
  });
});

it('retains Collect preparation and its error while the signer is still pending', async () => {
  const db = await createTestDb();
  const keys = createMockWalletKeys();
  const { myVault, blockWatch } = createVault({ db, walletKeys: keys });
  const tracker = new AppsCoreTracker(Promise.resolve(db), blockWatch as unknown as AppsCore.BlockWatch);
  const wallets = new WalletsForArgon({
    walletKeys: keys,
    dbPromise: Promise.resolve(db),
    blockWatch: blockWatch as unknown as AppsCore.BlockWatch,
    currency: {} as AppsCore.Currency,
  });
  const operation = new AccountCommitmentCollect(
    myVault,
    wallets,
    new SetAccountCommitment(keys, tracker, wallets),
    tracker,
  );
  const collect = new EarningsCollect(myVault, tracker, wallets, () => undefined, operation);
  const signer = AppsCore.createDeferred<AppsCore.TxSigner>();
  try {
    const pending = collect.collectWithCommitment(
      {
        txSigner: signer.promise,
        terms: { noticeFrames: 365, exitCirculation: 1_000_000_000_000_000_000n },
        withdrawableArgons: 0n,
        withdrawableArgonots: 0n,
      },
      () => [],
    );
    expect(collect.data.submission).toBeDefined();
    expect(collect.data.error).toBe('');

    signer.reject(new Error('Signing was cancelled'));
    await expect(pending).rejects.toThrow('Signing was cancelled');
    expect(collect.data.submission).toBeUndefined();
    expect(collect.data.error).toBe('Signing was cancelled');
    expect(await db.transactionsTable.fetchAll()).toEqual([]);
  } finally {
    await tracker.shutdown();
    await db.close();
  }
});

it('prepares commitment before vault approvals, Bitcoin cosign, revenue, and linked earnings in one batch', async () => {
  const db = await createTestDb();
  const keys = createMockWalletKeys();
  const { myVault, blockWatch } = createVault({ db, walletKeys: keys });
  const authenticate = vi.fn(async () => undefined);
  const globalCouncil = new GlobalCouncil(Promise.resolve(db), keys, {} as MiningFrames, authenticate);
  Object.assign(myVault, { globalCouncil });
  const approvals = vi.spyOn(globalCouncil, 'refresh').mockResolvedValue([
    {
      approvalHash: `0x${'12'.repeat(32)}`,
      queueNonce: 1n,
      targetKind: 'globalIssuanceCouncilRotation',
      targetCouncilHash: `0x${'34'.repeat(32)}`,
    },
  ]);
  const councilSignature = vi.spyOn(keys, 'signEthereumPersonalMessage').mockResolvedValue(`0x${'56'.repeat(65)}`);
  const registry = getOfflineRegistry();
  const commitmentTx = { kind: 'commitment' } as unknown as SubmittableExtrinsic;
  let councilTx = { kind: 'council approval', approval: 1 } as unknown as SubmittableExtrinsic;
  const cosignTx = { kind: 'Bitcoin cosign' } as unknown as SubmittableExtrinsic;
  const client = {
    registry,
    consts: { crosschainTransfer: { maxQueueApprovalsPerCall: 32 } },
    createType: registry.createType.bind(registry),
    query: {
      operationalAccounts: {
        operationalAccounts: { multi: async () => [null, null] },
        operationalAccountBySubAccount: {
          multi: async () => [keys.operationalAddress, keys.operationalAddress],
        },
      },
      vaults: {
        pendingCosignsByVault: { keys: async () => [] },
        revenuePerFrameByVault: async () => [{ uncollectedRevenue: 40n }],
      },
    },
    tx: {
      crosschainTransfer: { approveQueueEntries: () => councilTx },
      treasuryPositions: {
        collect: () => ({ kind: 'vault revenue' }),
        collectFor: () => ({ kind: 'linked earnings' }),
      },
      utility: {
        batchAll: (calls: Array<{ kind: string; approval?: number }>) => ({
          calls,
          method: { toHex: () => `0x${Buffer.from(JSON.stringify(calls)).toString('hex')}` },
        }),
      },
    },
  } as unknown as AppsCore.ArgonClient;
  const finalizedClient = vi.spyOn(mainchainStore, 'getFinalizedClient').mockResolvedValue(client);
  const affordability = vi
    .spyOn(AppsCore.TxSubmitter.prototype, 'canAfford')
    .mockResolvedValue({ availableBalance: 1_000_000n, canAfford: true, txFee: 2n });
  const pendingCosigns = vi.spyOn(Vault, 'getPendingCosigns').mockResolvedValue({
    lockIds: [],
    orphanCounts: new Map([[keys.miningBotAddress, 1]]),
  });
  const orphanCosigns = vi.spyOn(myVault, 'buildPendingOrphanCosignTxs').mockResolvedValue([
    {
      tx: cosignTx,
      metadata: {
        lockId: 11,
        ownerAccount: keys.miningBotAddress,
        txid: 'synthetic-tx',
        vout: 0,
        vaultSignatureHex: '0x11',
      },
    },
  ]);
  try {
    myVault.data.metadata = await db.vaultsTable.insert({
      id: 7,
      hdPath: 'vault',
      createdAtBlockHeight: 1,
      isClosed: false,
    });
    myVault.data.createdVault = createTestVault({
      vaultId: 7,
      operatorAccountId: keys.defaultArgonAddress,
      delegateAccountId: null,
    });
    const signer = await keys.getDefaultArgonSigner();
    const terms = { noticeFrames: 180, exitCirculation: 100_000_000_000n * 1_000_000n };
    const snapshot: AppsCore.AccountCommitmentReady = {
      status: 'ready',
      account: signer.address,
      defaultAccount: signer.address,
      frameId: 50,
      hasEnrolled: false,
      currentTerms: null,
      rewardShareParts: 10_000,
      baseRewardShareParts: 10_000,
      circulationAtFrameStart: 2_000_000_000n * 1_000_000n,
      programExitCirculation: 1_000_000_000_000n * 1_000_000n,
      maxNoticeFrames: 365,
      netExternalInvestmentInMicrogons: 0n,
      reservedWithdrawableValueInMicrogons: 0n,
      notices: [],
      held: { Argon: { total: 0n, eligible: 0n }, Argonot: { total: 0n, eligible: 0n } },
    };
    const wallets = new WalletsForArgon({
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch: blockWatch as unknown as AppsCore.BlockWatch,
      currency: {} as AppsCore.Currency,
    });
    const setCommitment = new SetAccountCommitment(keys, {} as TransactionTracker, wallets);
    vi.spyOn(setCommitment, 'prepare').mockResolvedValue({
      tx: commitmentTx,
      snapshot,
      preview: AppsCore.previewAccountCommitmentChange(snapshot, terms),
    } as unknown as Awaited<ReturnType<SetAccountCommitment['prepare']>>);
    const combined = new AccountCommitmentCollect(myVault, wallets, setCommitment, {} as TransactionTracker);
    const input = {
      client,
      txSigner: signer,
      terms,
      withdrawableArgons: 20n,
      withdrawableArgonots: 0n,
      accounts: [keys.defaultArgonAddress, keys.miningBotAddress],
      authentication: globalCouncil.createApprovalAuthentication(),
    };
    const prepared = await combined.prepare(input);
    await combined.prepare(input);

    const calls = (prepared.tx as unknown as { calls: Array<{ kind: string }> }).calls;
    expect(calls.map(call => call.kind)).toEqual([
      'commitment',
      'council approval',
      'Bitcoin cosign',
      'vault revenue',
      'linked earnings',
    ]);
    expect(prepared.metadata.vault?.actionType).toBe('collectRevenue');
    expect(prepared.txFeePlusTip).toBe(2n);
    expect(affordability).toHaveBeenCalledWith({
      tip: undefined,
      unavailableBalance: 20n,
      includeExistentialDeposit: undefined,
    });
    councilTx = { kind: 'council approval', approval: 2 } as unknown as SubmittableExtrinsic;
    await expect(combined.submit(input, prepared)).rejects.toThrow('Review the updated preview');
    expect(authenticate).toHaveBeenCalledOnce();

    const nextAction = await combined.prepare({
      ...input,
      authentication: globalCouncil.createApprovalAuthentication(),
    });
    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(nextAction.operationKey).toBe(prepared.operationKey);
    expect(nextAction.metadata).toEqual(prepared.metadata);

    authenticate.mockRejectedValueOnce(new Error('Authentication cancelled'));
    await expect(
      combined.prepare({ ...input, authentication: globalCouncil.createApprovalAuthentication() }),
    ).rejects.toThrow('Authentication cancelled');
  } finally {
    approvals.mockRestore();
    councilSignature.mockRestore();
    affordability.mockRestore();
    finalizedClient.mockRestore();
    pendingCosigns.mockRestore();
    orphanCosigns.mockRestore();
    await db.close();
  }
});

it('restores a finalized commitment Collect after receipts publish but vault completion fails', async () => {
  const db = await createTestDb();
  const keys = createMockWalletKeys();
  const blockHash = `0x${'11'.repeat(32)}`;
  const blockEvents: AppsCore.RuntimeSystemEventRecord[] = [];
  const getClient = vi
    .spyOn(mainchainStore, 'getMainchainClient')
    .mockResolvedValue({ registry: getOfflineRegistry() } as unknown as AppsCore.ArgonClient);
  const getFinalized = vi.spyOn(mainchainStore, 'getFinalizedClient').mockResolvedValue({
    query: { vaults: { revenuePerFrameByVault: async () => [] } },
  } as unknown as AppsCore.ArgonCurrentQueryClient);
  const initial = createVault({ db, walletKeys: keys, blockEvents, headerByHeight: { 100: blockHash } });
  Object.assign(initial.blockWatch, { start: async () => undefined });
  const tracker = new AppsCoreTracker(Promise.resolve(db), initial.blockWatch as unknown as AppsCore.BlockWatch);
  const scenario = createVault({
    db,
    walletKeys: keys,
    transactionTracker: tracker,
    blockEvents,
    headerByHeight: { 100: blockHash },
  });
  const wallets = new WalletsForArgon({
    walletKeys: keys,
    dbPromise: Promise.resolve(db),
    blockWatch: scenario.blockWatch as unknown as AppsCore.BlockWatch,
    currency: {} as AppsCore.Currency,
  });
  let restartedTracker: AppsCoreTracker | undefined;
  try {
    const metadata = await db.vaultsTable.insert({
      id: 7,
      hdPath: 'vault',
      createdAtBlockHeight: 1,
      isClosed: false,
    });
    const createdVault = createTestVault({
      vaultId: 7,
      operatorAccountId: keys.defaultArgonAddress,
      delegateAccountId: null,
    });
    scenario.myVault.data.metadata = metadata;
    scenario.myVault.data.createdVault = createdVault;
    const amounts = { ...AppsCore.emptyCollectAmounts(), vaultEarnings: 40n };
    const linkedAmounts = { ...AppsCore.emptyCollectAmounts(), miningEarnings: 5n };
    const vaultEvent: AppsCore.RuntimeEvent = {
      section: 'vaults',
      method: 'VaultCollected',
      data: { vaultId: 7, collectedRevenueMicrogons: 40n, grossRevenueMicrogons: 50n },
    };
    const payment: AppsCore.RuntimeEvent = {
      section: 'treasuryPositions',
      method: 'Collected',
      data: { account: keys.defaultArgonAddress, recipient: keys.defaultArgonAddress, amounts },
    };
    const linkedPayment: AppsCore.RuntimeEvent = {
      section: 'treasuryPositions',
      method: 'Collected',
      data: { account: keys.miningBotAddress, recipient: keys.defaultArgonAddress, amounts: linkedAmounts },
    };
    for (const event of [vaultEvent, payment, linkedPayment]) {
      blockEvents.push({
        event,
        phase: { type: 'ApplyExtrinsic' as const, value: 0 },
        topics: [],
      });
    }
    const tx = await db.transactionsTable.insert({
      extrinsicHash: `0x${'33'.repeat(32)}`,
      extrinsicMethodJson: {},
      metadataJson: {
        terms: { noticeFrames: 180, exitCirculation: 100_000_000_000n * 1_000_000n },
        withdrawableArgons: 0n,
        withdrawableArgonots: 0n,
        accounts: [keys.defaultArgonAddress, keys.miningBotAddress],
        vault: {
          vaultId: 7,
          actionType: 'collectRevenue',
          expectedCollectRevenue: 50n,
          cosignedReleases: [],
          moveTo: AppsCore.MoveTo.DefaultArgon,
        },
      },
      extrinsicType: ExtrinsicType.AccountCommitmentCollect,
      accountAddress: keys.defaultArgonAddress,
      submittedAtBlockHeight: 99,
      submittedAtTime: new Date('2026-01-11T00:00:00Z'),
      txNonce: 0,
    });
    await db.transactionsTable.recordInBlock(tx, {
      blockNumber: 100,
      blockHash,
      blockTime: new Date('2026-01-11T00:01:00Z'),
      tip: 0n,
      feePlusTip: 1n,
      extrinsicIndex: 0,
      transactionEvents: [vaultEvent, payment, linkedPayment],
    });
    await db.transactionsTable.markFinalized(tx);
    await db.execute(
      "CREATE TRIGGER fail_completion BEFORE INSERT ON VaultCollectCompletions BEGIN SELECT RAISE(ABORT, 'vault completion failed'); END",
    );

    const operation = new AccountCommitmentCollect(
      scenario.myVault,
      wallets,
      new SetAccountCommitment(keys, tracker, wallets),
      tracker,
    );
    await operation.load();
    const info = tracker.data.txInfos.find(candidate => candidate.tx.id === tx.id)!;
    await expect(info.waitForPostProcessing).rejects.toThrow('vault completion failed');
    expect((await wallets.readCollectionHistory()).map(receipt => [receipt.account, receipt.amounts])).toEqual([
      [keys.defaultArgonAddress, amounts],
      [keys.miningBotAddress, linkedAmounts],
    ]);
    expect(await db.vaultsTable.getCompletedCollectTransactions()).toEqual(new Set());

    await db.execute('DROP TRIGGER fail_completion');
    await tracker.shutdown();
    restartedTracker = new AppsCoreTracker(Promise.resolve(db), initial.blockWatch as unknown as AppsCore.BlockWatch);
    const restarted = createVault({
      db,
      walletKeys: keys,
      transactionTracker: restartedTracker,
      blockEvents,
      headerByHeight: { 100: blockHash },
    });
    restarted.myVault.data.metadata = (await db.vaultsTable.get())!;
    restarted.myVault.data.createdVault = createdVault;
    const restartedWallets = new WalletsForArgon({
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch: restarted.blockWatch as unknown as AppsCore.BlockWatch,
      currency: {} as AppsCore.Currency,
    });
    await new AccountCommitmentCollect(
      restarted.myVault,
      restartedWallets,
      new SetAccountCommitment(keys, restartedTracker, restartedWallets),
      restartedTracker,
    ).load();
    const restored = restartedTracker.data.txInfos.find(candidate => candidate.tx.id === tx.id)!;
    await restored.waitForPostProcessing;
    expect(restored.hasFailedPostProcessing).toBe(false);
    expect(restarted.myVault.data.pendingCollectTxInfo).toBeNull();
    expect(await db.vaultsTable.getCompletedCollectTransactions()).toEqual(new Set([tx.id]));
    expect((await restartedWallets.readCollectionHistory()).map(receipt => [receipt.account, receipt.amounts])).toEqual(
      [
        [keys.defaultArgonAddress, amounts],
        [keys.miningBotAddress, linkedAmounts],
      ],
    );
    expect(await db.vaultRevenueEventsTable.fetchAll()).toMatchObject([{ amount: 40n, source: 'vaultCollect' }]);
    expect((await db.vaultsTable.get())?.operationalFeeMicrogons).toBe(1n);
    expect(await db.transactionsTable.fetchAll()).toHaveLength(1);
  } finally {
    await tracker.shutdown();
    await restartedTracker?.shutdown();
    await db.close();
    getClient.mockRestore();
    getFinalized.mockRestore();
  }
});

it.each([
  { paidRevenue: 40n, grossRevenue: 50n, eventVersion: 163 },
  { paidRevenue: 0n, grossRevenue: 10n, eventVersion: 163 },
  { paidRevenue: 0n, grossRevenue: 0n, eventVersion: 163 },
  { paidRevenue: 40n, grossRevenue: 40n, eventVersion: 162 },
])(
  'resumes composite collection paying $paidRevenue of $grossRevenue vault revenue from spec $eventVersion',
  async ({ paidRevenue, grossRevenue, eventVersion }) => {
    const db = await createTestDb();
    const keys = createMockWalletKeys();
    const block = {
      blockNumber: 100,
      blockHash: `0x${'11'.repeat(32)}`,
      blockTime: Date.UTC(2026, 0, 11),
      parentHash: `0x${'22'.repeat(32)}`,
      tick: 100,
      author: 'synthetic-author',
    };
    const signed: SubmittableExtrinsic[] = [];
    const registry = getOfflineRegistry();
    const sign = vi.spyOn(AppsCore.TxSubmitter.prototype, 'sign').mockImplementation(async function (
      this: AppsCore.TxSubmitter,
      options = {},
    ) {
      const hash = `0x${(signed.length + 1).toString(16).padStart(64, '0')}`;
      const tx = {
        hash: { toHex: () => hash },
        nonce: numberCodec(Number(options.nonce ?? 0)),
        method: this.tx.method,
        era: registry.createType('ExtrinsicEra', 0),
        send: async () => undefined,
      };
      const signedTx = tx as unknown as SubmittableExtrinsic;
      signed.push(signedTx);
      return signedTx;
    });
    const affordability = vi
      .spyOn(AppsCore.TxSubmitter.prototype, 'canAfford')
      .mockResolvedValue({ availableBalance: 1_000n, canAfford: true, txFee: 1n });
    let vaultRevenue = 40n;
    let registeredSources = false;
    const ownerQueries = runtimeClient({
      registry,
      query: {
        operationalAccounts: {
          operationalAccounts: {
            multi: async (accounts: string[]) =>
              accounts.map(account =>
                registry.createType(
                  'Option<PalletOperationalAccountsOperationalAccount>',
                  registeredSources && account === keys.operationalAddress
                    ? { vaultAccount: keys.defaultArgonAddress, miningAccount: keys.miningBotAddress }
                    : null,
                ),
              ),
          },
          operationalAccountBySubAccount: {
            multi: async (accounts: string[]) =>
              accounts.map(account =>
                registry.createType(
                  'Option<AccountId32>',
                  registeredSources && (account === keys.defaultArgonAddress || account === keys.miningBotAddress)
                    ? keys.operationalAddress
                    : null,
                ),
              ),
          },
        },
      },
    });
    const query = {
      operationalAccounts: ownerQueries.query.operationalAccounts,
      vaults: {
        pendingCosignsByVault: { keys: async () => [] },
        revenuePerFrameByVault: async () => [{ uncollectedRevenue: vaultRevenue }],
      },
      system: { account: async () => ({ nonce: 0 }) },
    };
    const calls = decorateExtrinsics(registry, registry.metadata, 16);
    const client = {
      registry,
      query,
      tx: Object.assign((tx: unknown) => tx, {
        treasuryPositions: {
          collect: () => registry.createType('Extrinsic', { method: calls.treasuryPositions.collect() }),
          collectFor: (account: string) =>
            registry.createType('Extrinsic', { method: calls.treasuryPositions.collectFor(account) }),
        },
        utility: {
          batchAll: (txs: SubmittableExtrinsic[]) =>
            registry.createType('Extrinsic', { method: calls.utility.batchAll(txs.map(tx => tx.method)) }),
        },
      }),
      rpc: {
        chain: { getHeader: async () => ({ number: numberCodec(100) }) },
        system: { accountNextIndex: async () => numberCodec(0) },
        author: { pendingExtrinsics: async () => signed },
      },
    };
    const blockWatch = {
      start: async () => undefined,
      bestBlockHeader: block,
      finalizedBlockHeader: block,
      getHeader: async () => block,
      getApi: async () => client,
      events: { on: () => () => undefined },
    } as unknown as AppsCore.BlockWatch;
    const tracker = new AppsCoreTracker(Promise.resolve(db), blockWatch);
    tracker.data = reactive(tracker.data) as TransactionTracker['data'];
    const getClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client as any);
    const getFinalized = vi.spyOn(mainchainStore, 'getFinalizedClient').mockResolvedValue(client as any);
    const findTransaction = vi.spyOn(AppsCore.TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
    let restartedTracker: AppsCoreTracker | undefined;
    const collectionEvents: AppsCore.RuntimeSystemEventRecord[] = [];
    try {
      const { myVault, collect } = createVault({
        db,
        walletKeys: keys,
        transactionTracker: tracker,
        blockEvents: collectionEvents,
        headerByHeight: { 100: block.blockHash },
      });
      myVault.data.metadata = await db.vaultsTable.insert({
        id: 7,
        hdPath: 'vault',
        createdAtBlockHeight: 1,
        isClosed: false,
      });
      myVault.data.createdVault = createTestVault({
        vaultId: 7,
        operatorAccountId: keys.defaultArgonAddress,
        delegateAccountId: null,
      });
      myVault.data.pendingCollectRevenue = 40n;
      const wallets = [
        new WalletForArgon('argon', keys.defaultArgonAddress, Promise.resolve(db)),
        new WalletForArgon('miningBot', keys.miningBotAddress, Promise.resolve(db)),
        new WalletForArgon('operational', keys.operationalAddress, Promise.resolve(db)),
      ];
      const accounts: IArgonAccountBalance[] = wallets.map(wallet => {
        const available = {
          ...AppsCore.emptyCollectAmounts(),
          miningEarnings: 10n,
          vaultEarnings: wallet.type === 'argon' ? 40n : 0n,
        };
        return {
          wallet,
          address: wallet.address,
          availableMicrogons: 1_000n,
          reservedMicrogons: 0n,
          availableMicronots: 0n,
          reservedMicronots: 0n,
          microgonHolds: [],
          micronotHolds: [],
          earnings: {
            account: wallet.address,
            available,
            collectionEstimateBasis: {
              settledGross: available,
              withheldToDate: AppsCore.emptyCollectAmounts(),
              pendingBidCostRecovery: AppsCore.emptyCollectAmounts(),
              partialReasons: wallet.type === 'argon' ? ['vault-collection'] : [],
            },
            collected: AppsCore.emptyCollectAmounts(),
            hasPoolPositions: false,
            canSettlePoolEarnings: false,
            earningsStartFrame: 1,
            hasMoreIndexedEarnings: false,
          },
        };
      });
      accounts[2].earnings!.available = AppsCore.emptyCollectAmounts();
      accounts[2].earnings!.collectionEstimateBasis.settledGross = AppsCore.emptyCollectAmounts();
      await expect(collect.collect(accounts)).rejects.toThrow('Complete operational registration');
      expect(await db.transactionsTable.fetchAll()).toEqual([]);
      registeredSources = true;
      const first = await collect.collect(accounts);
      expect(first[0].hasPendingPostProcessing).toBe(true);
      expect(first.map(info => [info.tx.accountAddress, info.tx.extrinsicType])).toEqual([
        [keys.defaultArgonAddress, ExtrinsicType.VaultCollect],
      ]);
      expect(await db.transactionsTable.fetchAll()).toHaveLength(1);
      expect((first[0].tx.metadataJson as IVaultCollectMetadata).accounts).toEqual([
        keys.defaultArgonAddress,
        keys.miningBotAddress,
      ]);
      const encoded = registry.createType('Call', signed[0].method.toHex());
      expect(encoded.section).toBe('utility');
      expect(encoded.method).toBe('batchAll');
      const children = registry.createType('Vec<Call>', encoded.args[0].toU8a());
      expect(children.map(call => `${call.section}.${call.method}`)).toEqual([
        'treasuryPositions.collect',
        'treasuryPositions.collectFor',
      ]);
      expect(children[1].args[0].toString()).toBe(keys.miningBotAddress);
      await collect.collect(accounts);
      expect(await db.transactionsTable.fetchAll()).toHaveLength(1);

      // Newly payable sources need their own transaction while the earlier source remains pending.
      accounts[2].earnings!.available = { ...AppsCore.emptyCollectAmounts(), miningEarnings: 10n };
      accounts[2].earnings!.collectionEstimateBasis.settledGross = accounts[2].earnings!.available;
      const withOperational = await collect.collect(accounts);
      const operationalAttempt = withOperational.find(info => !first.includes(info))!;
      expect(operationalAttempt.tx.metadataJson).toEqual({ accounts: [keys.operationalAddress] });
      expect(await db.transactionsTable.fetchAll()).toHaveLength(2);

      // A rejected native attempt is replaced; successful payments must never be resubmitted.
      const miningAttempt = operationalAttempt;
      await db.transactionsTable.recordSubmissionError(miningAttempt.tx, new Error('Synthetic native rejection'));
      miningAttempt.txResult.submissionError = new Error('Synthetic native rejection');
      await expect(miningAttempt.waitForPostProcessing).rejects.toThrow('Synthetic native rejection');
      const retried = await collect.collect(accounts);
      expect(retried.find(info => info.tx.extrinsicType === ExtrinsicType.EarningsCollect)?.tx.id).not.toBe(
        miningAttempt.tx.id,
      );
      expect(
        (await db.transactionsTable.fetchAll()).filter(tx => tx.extrinsicType === ExtrinsicType.EarningsCollect),
      ).toHaveLength(2);
      expect(await db.transactionsTable.fetchAll()).toHaveLength(3);

      // Cross each publication boundary: first the payment receipt, then vault completion and fees.
      const vaultAttempt = first[0];
      const payment = {
        section: 'treasuryPositions' as const,
        method: 'Collected' as const,
        data: {
          account: keys.defaultArgonAddress,
          recipient: keys.defaultArgonAddress,
          amounts: { ...AppsCore.emptyCollectAmounts(), vaultEarnings: paidRevenue, miningEarnings: 10n },
        },
      };
      const paidEvents: AppsCore.RuntimeEvent[] = [payment];
      const linkedPayment: AppsCore.RuntimeEvent = {
        section: 'treasuryPositions',
        method: 'Collected',
        data: {
          account: keys.miningBotAddress,
          recipient: keys.defaultArgonAddress,
          amounts: { ...AppsCore.emptyCollectAmounts(), miningEarnings: 10n, miningMicronots: 5n },
        },
      };
      paidEvents.push(linkedPayment);
      if (grossRevenue > 0n) {
        if (eventVersion === 163) {
          paidEvents.unshift({
            section: 'vaults',
            method: 'VaultCollected',
            data: { vaultId: 7, collectedRevenueMicrogons: paidRevenue, grossRevenueMicrogons: grossRevenue },
          });
        } else {
          paidEvents.unshift({
            section: 'vaults',
            method: 'VaultCollected',
            data: { vaultId: 7, revenue: paidRevenue },
          });
        }
      }
      collectionEvents.push(
        ...paidEvents.map(event => ({ event, phase: { type: 'ApplyExtrinsic' as const, value: 0 }, topics: [] })),
      );
      await db.transactionsTable.recordSubmissionError(vaultAttempt.tx, new Error('Synthetic subscription disconnect'));
      await db.transactionsTable.recordInBlock(vaultAttempt.tx, {
        blockNumber: 100,
        blockHash: block.blockHash,
        blockTime: new Date(block.blockTime),
        tip: 0n,
        feePlusTip: 1n,
        extrinsicIndex: 0,
        transactionEvents: paidEvents,
      });
      await db.transactionsTable.markFinalized(vaultAttempt.tx);
      await db.execute(
        "CREATE TRIGGER fail_collection BEFORE INSERT ON AccountCollections BEGIN SELECT RAISE(ABORT, 'collection publication failed'); END",
      );
      await vaultAttempt.txResult.setSeenInBlock(client as any, {
        blockNumber: 100,
        blockHash: Uint8Array.from(Buffer.from(block.blockHash.slice(2), 'hex')),
        extrinsicIndex: 0,
        events: paidEvents,
      });
      await vaultAttempt.txResult.setFinalized(client as any);
      await expect(vaultAttempt.waitForPostProcessing).rejects.toThrow('collection publication failed');
      expect(await db.accountCollectionsTable.fetchAll()).toEqual([]);
      await db.execute('DROP TRIGGER fail_collection');
      vaultRevenue = 0n;
      accounts[0].earnings!.available = AppsCore.emptyCollectAmounts();
      accounts[0].earnings!.collectionEstimateBasis.settledGross = AppsCore.emptyCollectAmounts();
      accounts[1].earnings!.available = AppsCore.emptyCollectAmounts();
      accounts[1].earnings!.collectionEstimateBasis.settledGross = AppsCore.emptyCollectAmounts();
      await db.execute(
        "CREATE TRIGGER fail_completion BEFORE INSERT ON VaultCollectCompletions BEGIN SELECT RAISE(ABORT, 'vault completion failed'); END",
      );
      const published = await collect.collect(accounts);
      expect(published[0].tx.id).toBe(vaultAttempt.tx.id);
      await expect(vaultAttempt.waitForPostProcessing).rejects.toThrow('vault completion failed');
      expect((await db.accountCollectionsTable.fetchAll())[0].amounts).toEqual(payment.data.amounts);
      expect((await db.vaultsTable.get())?.operationalFeeMicrogons ?? 0n).toBe(0n);
      expect(await db.vaultsTable.getCompletedCollectTransactions()).toEqual(new Set());
      await db.execute('DROP TRIGGER fail_completion');
      await tracker.shutdown();

      // Restart after the receipt commits, then overlap completion with another real fee result.
      restartedTracker = new AppsCoreTracker(Promise.resolve(db), blockWatch);
      restartedTracker.data = reactive(restartedTracker.data) as TransactionTracker['data'];
      const restarted = createVault({
        db,
        walletKeys: keys,
        transactionTracker: restartedTracker,
        blockEvents: collectionEvents,
        headerByHeight: { 100: block.blockHash },
      });
      restarted.myVault.data.metadata = (await db.vaultsTable.get())!;
      restarted.myVault.data.createdVault = myVault.createdVault;
      const feeWriteReached = createDeferred();
      const releaseFeeWrite = createDeferred();
      // Keep the real SQL write; pause it only to overlap the other native fee result.
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const originalSave = VaultsTable.prototype.save;
      const delayedSave = vi.spyOn(VaultsTable.prototype, 'save').mockImplementation(async function (
        this: VaultsTable,
        record,
      ) {
        if (record.operationalFeeMicrogons === 1n) {
          feeWriteReached.resolve();
          await releaseFeeWrite.promise;
        }
        await originalSave.call(this, record);
      });
      await restarted.collect.load();
      const restored = restartedTracker.data.txInfos.find(info => info.tx.id === vaultAttempt.tx.id)!;
      expect(restored.tx.submissionErrorJson?.message).toBe('Synthetic subscription disconnect');
      await feeWriteReached.promise;
      const otherResult = new AppsCore.TxResult({
        signedHash: `0x${'77'.repeat(32)}`,
        method: {},
        submittedTime: new Date(block.blockTime),
        submittedAtBlockNumber: 99,
        accountAddress: keys.defaultArgonAddress,
        nonce: 4,
      });
      await otherResult.setSeenInBlock(client as any, {
        blockNumber: 100,
        blockHash: Uint8Array.from(Buffer.from(block.blockHash.slice(2), 'hex')),
        extrinsicIndex: 4,
        events: [
          {
            section: 'transactionPayment',
            method: 'TransactionFeePaid',
            data: { who: keys.defaultArgonAddress, actualFee: 2n, tip: 0n },
          },
        ],
      });
      await otherResult.setFinalized(client as any);
      const otherFeePublication = restarted.myVault.trackTxResultFee(otherResult);
      releaseFeeWrite.resolve();
      await Promise.all([restored.waitForPostProcessing, otherFeePublication]);
      delayedSave.mockRestore();
      expect(restored.hasFailedPostProcessing).toBe(false);
      expect(restarted.myVault.data.pendingCollectTxInfo).toBeNull();
      expect((await db.vaultsTable.get())?.operationalFeeMicrogons).toBe(3n);
      expect(restarted.myVault.metadata?.operationalFeeMicrogons).toBe(3n);
      expect(await db.vaultsTable.getCompletedCollectTransactions()).toEqual(new Set([vaultAttempt.tx.id]));
      const receipts = await db.accountCollectionsTable.fetchAll();
      expect(receipts.map(receipt => [receipt.account, receipt.amounts])).toEqual([
        [keys.defaultArgonAddress, payment.data.amounts],
        [keys.miningBotAddress, linkedPayment.data.amounts],
      ]);
      const activities = buildWalletActivity({ transfers: [], transactions: [restored.tx], collections: receipts });
      expect(activities).toHaveLength(1);
      expect(activities[0].collections).toHaveLength(2);
      expect(decodeWalletActivity(activities[0]).amounts).toEqual({
        ARGN: paidRevenue + 20n,
        ARGNOT: 5n,
      });
      const revenueHistory = await db.vaultRevenueEventsTable.fetchAll();
      if (grossRevenue > 0n) expect(revenueHistory).toMatchObject([{ amount: paidRevenue, source: 'vaultCollect' }]);
      else expect(revenueHistory).toEqual([]);
      await restarted.collect.load();
      await restarted.collect.collect(accounts);
      expect((await db.vaultsTable.get())?.operationalFeeMicrogons).toBe(3n);
      expect(restarted.myVault.metadata?.operationalFeeMicrogons).toBe(3n);
      expect(await db.transactionsTable.fetchAll()).toHaveLength(3);

      // A completed vault command must also restore any missing account receipt.
      await restartedTracker.shutdown();
      await db.execute('DELETE FROM AccountCollections WHERE account = ?', [keys.miningBotAddress]);
      restartedTracker = new AppsCoreTracker(Promise.resolve(db), blockWatch);
      const repaired = createVault({
        db,
        walletKeys: keys,
        transactionTracker: restartedTracker,
        blockEvents: collectionEvents,
        headerByHeight: { 100: block.blockHash },
      });
      repaired.myVault.data.metadata = (await db.vaultsTable.get())!;
      repaired.myVault.data.createdVault = myVault.createdVault;
      await repaired.collect.load();
      await restartedTracker.data.txInfos.find(info => info.tx.id === vaultAttempt.tx.id)!.waitForPostProcessing;
      expect(await db.accountCollectionsTable.fetchAll()).toHaveLength(2);
      expect((await db.vaultsTable.get())?.operationalFeeMicrogons).toBe(3n);
      expect(await db.transactionsTable.fetchAll()).toHaveLength(3);
    } finally {
      await tracker.shutdown();
      await restartedTracker?.shutdown();
      await db.close();
      sign.mockRestore();
      affordability.mockRestore();
      getClient.mockRestore();
      getFinalized.mockRestore();
      findTransaction.mockRestore();
    }
  },
);

it('finishes flexible assets without a panel, retries only the failed refresh, and restores a pending update after restart', async () => {
  const db = await createTestDb();
  const keys = createMockWalletKeys();
  const registry = getOfflineRegistry();
  const block = {
    blockNumber: 100,
    blockHash: `0x${'64'.repeat(32)}`,
    blockTime: Date.UTC(2026, 0, 1),
    tick: 100,
    isFinalized: true,
  };
  const signed: SubmittableExtrinsic[] = [];
  const sign = vi.spyOn(AppsCore.TxSubmitter.prototype, 'sign').mockImplementation(async function (_options = {}) {
    const tx = {
      hash: { toHex: () => `0x${(signed.length + 1).toString(16).padStart(64, '0')}` },
      nonce: numberCodec(Number(_options.nonce ?? 0)),
      method: { toHuman: () => ({ section: 'utility', method: 'batchAll' }) },
      era: registry.createType('ExtrinsicEra', 0),
      send: async () => undefined,
    } as unknown as SubmittableExtrinsic;
    signed.push(tx);
    return tx;
  });
  const affordability = vi
    .spyOn(AppsCore.TxSubmitter.prototype, 'canAfford')
    .mockResolvedValue({ availableBalance: 1_000n, canAfford: true, txFee: 1n });
  const client = {
    registry,
    consts: { vaults: { revenueCollectionExpirationFrames: 10 } },
    query: {
      system: { account: async () => ({ nonce: 0 }) },
      treasury: { currentFrameVaultCapital: async () => null },
      bitcoinLocks: { lockIdsByVaultId: { keys: async () => [] } },
    },
    tx: Object.assign((tx: unknown) => tx, {
      bitcoinLocks: { setFlexible: (id: number, value: boolean) => ({ id, value }) },
      treasury: { setBondLotFlexible: (id: number, value: boolean) => ({ id, value }) },
      utility: { batchAll: (calls: unknown[]) => ({ calls }) },
    }),
    rpc: {
      chain: { getHeader: async () => ({ number: numberCodec(100) }) },
      system: { accountNextIndex: async () => numberCodec(0) },
      author: { pendingExtrinsics: async () => signed },
    },
  } as unknown as AppsCore.ArgonClient;
  const blockWatch = {
    start: async () => undefined,
    bestBlockHeader: block,
    finalizedBlockHeader: block,
    getApi: async () => client,
    getHeader: async () => block,
    events: { on: () => () => undefined },
  } as unknown as AppsCore.BlockWatch;
  const getClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client);
  const findTransaction = vi.spyOn(AppsCore.TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
  const currentVault = createTestVault({
    vaultId: 7,
    operatorAccountId: keys.vaultingAddress,
    delegateAccountId: null,
  });
  const getVault = vi.spyOn(Vault, 'get').mockResolvedValue(currentVault);
  const getCommitment = vi.spyOn(Vault, 'getArgonotSecuritization').mockResolvedValue(null);
  let chainFlexible = false;
  const currentLock = () =>
    createCurrentLock({
      lockId: 11,
      vaultId: 7,
      ownerAccount: keys.vaultingAddress,
      fundedSatoshis: 1_000n,
      isFlexible: chainFlexible,
    });
  const getIds = vi.spyOn(AppsCore.BitcoinLock, 'idsByOwner').mockResolvedValue([11]);
  const getLocks = vi
    .spyOn(AppsCore.BitcoinLock, 'getMany')
    .mockImplementation(async (_client, ids) => ids.map(() => new AppsCore.BitcoinLock(currentLock())));
  const release = vi.spyOn(AppsCore.BitcoinLock, 'getReleaseRequest').mockResolvedValue(undefined);
  const upstream = vi.spyOn(AppsCore.TreasuryRewards, 'readUpstreamContribution').mockResolvedValue({
    vaultId: undefined,
    targetMicrogons: 0n,
    requiredMicrogons: 0n,
    contributedMicrogons: 0n,
    bondTargetMicrogons: 0n,
    bitcoinTargetMicrogons: 0n,
    bondMicrogons: 0n,
    bitcoinMicrogons: 0n,
  });
  const makeBond = () =>
    new AppsCore.BondLot(
      22,
      {
        owner: keys.vaultingAddress,
        program: { type: 'Vault', value: { vaultId: 7, sharingPercent: BigNumber(1), bonusPercent: BigNumber(0) } },
        bonds: 2,
        createdFrameId: 1,
        participatedFrames: 0,
        lastFrameEarningsFrameId: 0,
        lastFrameEarnings: 0n,
        cumulativeEarnings: 0n,
        lockedFrameTerms: null,
        releaseFrameId: null,
        releaseReason: null,
        isFlexible: chainFlexible,
      },
      keys.vaultingAddress,
    );
  const makeBonds = () =>
    new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      {
        isLoadedPromise: Promise.resolve(),
        fetchMainchainRatesAtBlock: vi.fn<AppsCore.Currency['fetchMainchainRatesAtBlock']>(),
      },
      { blockWatch } as MiningFrames,
      keys,
    );
  let bonds = makeBonds();
  const readBonds = vi
    .spyOn(AppsCore.TreasuryBonds, 'getVaultBondState')
    .mockImplementation(async () => ({ ...bonds.getVaultBonds(7), bondLots: [makeBond()] }));
  const tracker = new AppsCoreTracker(Promise.resolve(db), blockWatch);
  let restartedTracker: AppsCoreTracker | undefined;
  try {
    const metadata = await db.vaultsTable.insert({
      id: 7,
      hdPath: 'synthetic-vault',
      createdAtBlockHeight: 1,
      isClosed: false,
    });
    const first = createVault({
      db,
      walletKeys: keys,
      transactionTracker: tracker,
      finalizedApi: client,
      flexibleBonds: bonds,
      headerByHeight: { 100: block.blockHash },
    });
    first.myVault.data = reactive(first.myVault.data) as MyVault['data'];
    first.myVault.data.metadata = metadata;
    first.myVault.data.createdVault = currentVault;
    first.blockWatch.bestBlockHeader = block;
    await first.myVault.refreshFlexibleAssets();
    const observed = computed(() => first.myVault.data.flexibleAssets.locks[0]?.isFlexible);
    expect(observed.value).toBe(false);
    expect(bonds.getVaultBonds(7).bondLots[0].isFlexible).toBe(false);
    const info = await first.myVault.setFlexibleAssets({
      bitcoinChanges: [{ lock: currentLock(), isFlexible: true }],
      bondChanges: [{ lot: makeBond(), isFlexible: true }],
      client,
    });
    expect(signed).toHaveLength(1);
    chainFlexible = true;
    const releaseLockRead = createDeferred();
    getLocks.mockImplementationOnce(async () => {
      await releaseLockRead.promise;
      throw new Error('Synthetic snapshot outage');
    });
    const bondReadsBeforeFailure = readBonds.mock.calls.length;
    await db.transactionsTable.recordInBlock(info.tx, {
      blockNumber: 100,
      blockHash: block.blockHash,
      blockTime: new Date(block.blockTime),
      extrinsicIndex: 0,
      transactionEvents: [],
      tip: 0n,
      feePlusTip: 1n,
    });
    await db.transactionsTable.markFinalized(info.tx);
    Object.assign(info.txResult, { blockNumber: 100, blockHash: new Uint8Array(32).fill(100), extrinsicIndex: 0 });
    await info.txResult.setFinalized(client);
    await vi.waitFor(() => expect(readBonds.mock.calls.length).toBeGreaterThan(bondReadsBeforeFailure));
    await new Promise(resolve => setTimeout(resolve, 0));
    releaseLockRead.resolve();
    await expect(info.waitForPostProcessing).rejects.toThrow('Synthetic snapshot outage');
    expect(observed.value).toBe(false);
    expect(bonds.getVaultBonds(7).bondLots[0].isFlexible).toBe(false);
    expect(info.tx.isFinalized).toBe(true);
    first.myVault.flexibleAssets.resume(info);
    await info.waitForPostProcessing;
    expect(observed.value).toBe(true);
    expect(first.myVault.data.flexibleAssets.bondLots[0].isFlexible).toBe(true);
    expect(bonds.getVaultBonds(7).bondLots[0].isFlexible).toBe(true);
    expect(signed).toHaveLength(1);
    expect(await db.transactionsTable.fetchAll()).toHaveLength(1);

    const pending = await first.myVault.setFlexibleAssets({
      bitcoinChanges: [{ lock: currentLock(), isFlexible: false }],
      bondChanges: [{ lot: makeBond(), isFlexible: false }],
      client,
    });
    await tracker.shutdown();
    // Released updates have only these two arrays; the new optional fields must not be required to resume them.
    await db.execute('UPDATE Transactions SET metadataJson = ? WHERE id = ?', [
      AppsCore.JsonExt.stringify({
        bitcoinChanges: pending.tx.metadataJson.bitcoinChanges,
        bondChanges: pending.tx.metadataJson.bondChanges,
      }),
      pending.tx.id,
    ]);
    bonds = makeBonds();
    restartedTracker = new AppsCoreTracker(Promise.resolve(db), blockWatch);
    const restarted = createVault({
      db,
      walletKeys: keys,
      transactionTracker: restartedTracker,
      finalizedApi: client,
      flexibleBonds: bonds,
      headerByHeight: { 100: block.blockHash },
    });
    restarted.myVault.vaults.vaultsById[7] = currentVault;
    restarted.blockWatch.bestBlockHeader = block;
    await restarted.myVault.load();
    const restored = restartedTracker.data.txInfos.find(tx => tx.tx.id === pending.tx.id)!;
    await vi.waitFor(() => expect(restored.hasPendingPostProcessing).toBe(true));
    expect(restarted.myVault.flexibleAssets.getPendingUpdate()?.tx.id).toBe(pending.tx.id);
    chainFlexible = false;
    await db.transactionsTable.recordInBlock(restored.tx, {
      blockNumber: 100,
      blockHash: block.blockHash,
      blockTime: new Date(block.blockTime),
      extrinsicIndex: 0,
      transactionEvents: [],
      tip: 0n,
      feePlusTip: 1n,
    });
    await db.transactionsTable.markFinalized(restored.tx);
    Object.assign(restored.txResult, { blockNumber: 100, blockHash: new Uint8Array(32).fill(100), extrinsicIndex: 0 });
    await restored.txResult.setFinalized(client);
    await restored.waitForPostProcessing;
    expect(restarted.myVault.data.flexibleAssets.locks[0].isFlexible).toBe(false);
    expect(bonds.getVaultBonds(7).bondLots[0].isFlexible).toBe(false);
    expect(signed).toHaveLength(2);
    expect(await db.transactionsTable.fetchAll()).toHaveLength(2);
    expect(restarted.myVault.flexibleAssets.getPendingUpdate()).toBeUndefined();
  } finally {
    await tracker.shutdown();
    await restartedTracker?.shutdown();
    await db.close();
    for (const spy of [
      sign,
      affordability,
      getClient,
      findTransaction,
      getVault,
      getCommitment,
      getIds,
      getLocks,
      release,
      upstream,
      readBonds,
    ])
      spy.mockRestore();
  }
});

it.each([false, true])(
  'finalizes renewal acceptance before signing and resumes delivery safely (owns lock: %s)',
  async ownsLock => {
    const db = await createTestDb();
    const keys = createMockWalletKeys('test test test test test test test test test test test junk');
    const hdPath = "m/84'/1'/0'";
    const vaultKey = HDKey.fromMasterSeed(
      bip39.mnemonicToSeedSync('test test test test test test test test test test test junk'),
      getBip32Version(BitcoinNetwork.Regtest),
    ).derive(hdPath);
    const ownerKey = HDKey.fromMasterSeed(new Uint8Array(32).fill(9));
    const lock = new AppsCore.BitcoinLock(
      createCurrentLock({
        lockId: 11,
        vaultId: 7,
        ownerAccount: ownsLock ? keys.defaultArgonAddress : createCurrentLock().ownerAccount,
        vaultPubkey: u8aToHex(vaultKey.deriveChild(0).publicKey),
        vaultClaimPubkey: u8aToHex(vaultKey.deriveChild(1).publicKey),
        ownerPubkey: u8aToHex(ownerKey.publicKey),
        vaultXpubSources: { parentFingerprint: vaultKey.identifier!.slice(0, 4), cosignHdIndex: 0, claimHdIndex: 1 },
        fundingUtxos: [{ utxoRef: { txid: `0x${'11'.repeat(32)}`, vout: 0 }, satoshis: 10_000n }],
      }),
    );
    lock.p2wshScriptHashHex = new CosignScript(lock, BitcoinNetwork.Regtest).calculateScriptPubkey();
    const successor = new AppsCore.BitcoinLock({
      ...lock,
      lockId: 12,
      vaultClaimHeight: 53_060,
      openClaimHeight: 57_380,
      fundedSatoshis: 0n,
      fundingUtxos: [],
    });
    successor.p2wshScriptHashHex = new CosignScript(successor, BitcoinNetwork.Regtest).calculateScriptPubkey();
    const makeRequest = (fee: bigint, source = lock, nextLock = successor) => {
      const psbt = new CosignScript(source, BitcoinNetwork.Regtest).getCosignPsbt({
        utxos: source.fundingUtxos,
        releaseRequest: {
          toScriptPubkey: nextLock.p2wshScriptHashHex,
          destinationSatoshis: source.fundedSatoshis - fee,
          changeSatoshis: 0n,
          bitcoinNetworkFee: fee,
        },
      });
      psbt.updateInput(0, { sequence: 0xfffffffd });
      psbt.sign(ownerKey.privateKey!);
      return {
        successorLockId: nextLock.lockId,
        bitcoinNetworkFee: fee,
        redemptionAmount: 0n,
        expectedTransactionId: u8aToHex(sha256AsU8a(sha256AsU8a(psbt.unsignedTx))),
        ownerSignatures: [psbt.getInput(0).partialSig![0][1]],
        expiresAtBitcoinHeight: 600,
      } satisfies AppsCore.IBitcoinLockRollover['request'];
    };
    const request = makeRequest(1_000n);
    const realSigner = vi.spyOn(BitcoinSigner.prototype, 'vaultCosignPsbt');
    const locks = new Map([
      [11, lock],
      [12, successor],
    ]);
    const proposals = new Map([[11, request]]);
    const acceptances = new Map<number, NonNullable<AppsCore.IBitcoinLockRollover['acceptance']>>();
    const broadcast = vi
      .spyOn(BitcoinMempool.prototype, 'broadcastTx')
      .mockRejectedValueOnce(new Error('Synthetic Bitcoin outage'));
    const bitcoinStatus = vi.spyOn(BitcoinMempool.prototype, 'getTxStatus').mockResolvedValue(undefined);
    const registry = getOfflineRegistry();
    const block = {
      blockNumber: 100,
      blockHash: `0x${'10'.repeat(32)}`,
      parentHash: `0x${'09'.repeat(32)}`,
      blockTime: Date.UTC(2026, 0, 1),
      frameId: 10,
      tick: 100,
      author: 'synthetic',
      isFinalized: true,
    };
    const calls = decorateExtrinsics(registry, registry.metadata, 16);
    const client = {
      registry,
      tx: {
        bitcoinLocks: {
          cosignRollover: (lockId: number, txid: string) =>
            registry.createType('Extrinsic', { method: calls.bitcoinLocks.cosignRollover(lockId, txid) }),
        },
      },
      query: {
        bitcoinUtxos: { bitcoinNetwork: async () => ({ type: 'Regtest' }) },
        bitcoinLocks: {
          lockIdsByVaultId: { keys: async () => [...locks.keys()].map(id => ({ args: [7, id] })) },
          lockRolloverRequestsById: { multi: async (ids: number[]) => ids.map(id => proposals.get(id) ?? null) },
          lockRolloverAcceptancesById: {
            multi: async (ids: number[]) => ids.map(id => acceptances.get(id) ?? null),
          },
          pendingLockRolloverSettlements: { multi: async (ids: number[]) => ids.map(() => null) },
          locksById: { multi: async (ids: number[]) => ids.map(id => locks.get(id)) },
        },
        vaults: { pendingCosignsByVault: { keys: async () => [] }, revenuePerFrameByVault: async () => [] },
      },
    } as unknown as AppsCore.ArgonClient;
    // Locks are already normalized protocol objects at the external chain fixture boundary.
    const getMany = vi
      .spyOn(AppsCore.BitcoinLock, 'getMany')
      .mockImplementation(async (_api, ids) => ids.map(id => locks.get(id)));
    let bestAcceptance: AppsCore.IBitcoinLockRollover['acceptance'] = null;
    const bestClient = {
      ...client,
      query: {
        ...client.query,
        bitcoinLocks: {
          ...client.query.bitcoinLocks,
          lockRolloverAcceptancesById: {
            multi: async (ids: number[]) =>
              ids.map(id => {
                if (id === 11 && bestAcceptance) return bestAcceptance;
                return acceptances.get(id) ?? null;
              }),
          },
        },
      },
      rpc: { chain: { getFinalizedHead: async () => block.blockHash } },
      at: async (hash: string) => {
        if (hash !== block.blockHash) throw new Error('Expected the finalized block hash');
        return client;
      },
    } as unknown as AppsCore.ArgonClient;
    const readFinalizedClient = mainchainStore.getFinalizedClient;
    const getClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(bestClient);
    const getFinalized = vi
      .spyOn(mainchainStore, 'getFinalizedClient')
      .mockImplementation(() => readFinalizedClient(bestClient));
    const blockWatch = {
      start: async () => {},
      events: { on: () => () => {} },
      bestBlockHeader: block,
      finalizedBlockHeader: block,
      getHeader: async () => block,
      getEventsWithSpec: async () => ({ events: [], api: client, specVersion: 163 }),
    } as unknown as AppsCore.BlockWatch;
    const tracker = new AppsCoreTracker(Promise.resolve(db), blockWatch);
    let restartedTracker: AppsCoreTracker | undefined;
    try {
      const { myVault } = createVault({ db, walletKeys: keys, transactionTracker: tracker, finalizedApi: client });
      vi.spyOn(myVault as unknown as IMyVaultTestTarget, 'updateCollectDeadlines').mockImplementation(() => {});
      myVault.data.metadata = await db.vaultsTable.insert({ id: 7, hdPath, createdAtBlockHeight: 1, isClosed: false });
      myVault.data.createdVault = createTestVault({
        vaultId: 7,
        operatorAccountId: keys.vaultingAddress,
        delegateAccountId: null,
      });
      await myVault.refreshFinalizedBitcoinCosignState(client, 7);
      expect(myVault.collectBuilder.getBitcoinSigningRequests()[0].kind).toBe('Rollover');
      expect(myVault.collectBuilder.getNotice()?.signatureCount).toBe(1);
      const submission = (await myVault.collectBuilder.buildPendingSubmission({
        client,
        finalizedClient: client,
        moveTo: AppsCore.MoveTo.VaultingSecurity,
      }))!;
      expect(submission.txs[0].method.method).toBe('cosignRollover');
      expect(broadcast).not.toHaveBeenCalled();
      expect(realSigner).not.toHaveBeenCalled();
      // The best head can include acceptance before it is finalized. Even an explicit delivery
      // request must ignore it and re-read the finalized snapshot before using the vault key.
      bestAcceptance = { request, repaidBitcoinNetworkFee: request.bitcoinNetworkFee, acceptedAtBlockNumber: 100 };
      await expect(myVault.cosignBitcoinRollovers(submission.metadata.cosignedRollovers)).rejects.toThrow(
        'renewal is not finalized yet',
      );
      expect(realSigner).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();

      const tx = await db.transactionsTable.insert({
        extrinsicHash: `0x${'33'.repeat(32)}`,
        extrinsicMethodJson: submission.txs[0].method.toJSON(),
        metadataJson: { ...submission.metadata, collectionPublicationVersion: 1 },
        extrinsicType: ExtrinsicType.VaultCollect,
        accountAddress: keys.vaultingAddress,
        submittedAtBlockHeight: 99,
        submittedAtTime: new Date(block.blockTime - 1_000),
        txNonce: 0,
      });
      const finalized = createDeferred<Uint8Array>();
      const events: AppsCore.RuntimeSystemEventRecord['event'][] = [
        {
          section: 'bitcoinLocks',
          method: 'BitcoinLockRolloverAccepted',
          data: {
            lockId: 11,
            successorLockId: 12,
            expectedTransactionId: request.expectedTransactionId,
            redemptionAmount: 0n,
          },
        },
      ];
      const info = new TransactionInfo<IVaultCollectMetadata>({
        tx,
        txResult: {
          waitForFinalizedBlock: finalized.promise,
          blockNumber: 100,
          extrinsicIndex: 0,
          events,
        } as unknown as AppsCore.TxResult,
      });
      const wallets = new WalletsForArgon({
        walletKeys: keys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency: new AppsCore.Currency({ events: { on: () => () => {} } } as unknown as AppsCore.MainchainClients),
      });
      const operation = new VaultCollect(myVault, tracker, wallets, ExtrinsicType.VaultCollect);
      operation.resume(info);
      // The chain can finalize before the local transaction watcher reports it. Collect must
      // still await its finalization boundary before starting post-processing and signing.
      proposals.delete(11);
      acceptances.set(11, bestAcceptance);
      await new Promise(resolve => setImmediate(resolve));
      expect(broadcast).not.toHaveBeenCalled();
      expect(realSigner).not.toHaveBeenCalled();
      bestAcceptance = null;
      await db.transactionsTable.recordInBlock(tx, {
        blockNumber: 100,
        blockHash: block.blockHash,
        blockTime: new Date(block.blockTime),
        tip: 0n,
        feePlusTip: 1n,
        extrinsicIndex: 0,
        transactionEvents: events,
      });
      await db.transactionsTable.markFinalized(tx, { blockNumber: 100, blockTime: new Date(block.blockTime) });
      finalized.resolve(hexToU8a(block.blockHash));
      await expect(info.waitForPostProcessing).rejects.toThrow('Synthetic Bitcoin outage');
      expect(await db.vaultsTable.getCompletedCollectTransactions()).toEqual(new Set());
      expect(broadcast).toHaveBeenCalledTimes(1);
      const firstBytes = Transaction.fromRaw(hexToU8a(broadcast.mock.calls[0][0]));
      expect(`0x${firstBytes.hash}`).toBe(request.expectedTransactionId);
      expect(firstBytes.getInput(0).sequence).toBe(0xfffffffd);
      expect(firstBytes.getInput(0).finalScriptWitness!.length).toBeGreaterThan(2);
      await tracker.shutdown();

      // Another accepted fee version must not strand the saved Collect attempt at its earlier txid.
      const replacement = makeRequest(2_000n);
      acceptances.set(11, {
        request: replacement,
        repaidBitcoinNetworkFee: replacement.bitcoinNetworkFee,
        acceptedAtBlockNumber: 101,
      });
      restartedTracker = new AppsCoreTracker(Promise.resolve(db), blockWatch);
      const restarted = createVault({
        db,
        walletKeys: keys,
        transactionTracker: restartedTracker,
        finalizedApi: client,
      });
      vi.spyOn(restarted.myVault as unknown as IMyVaultTestTarget, 'updateCollectDeadlines').mockImplementation(
        () => {},
      );
      restarted.myVault.data.metadata = (await db.vaultsTable.get())!;
      restarted.myVault.data.createdVault = myVault.data.createdVault;
      const sent: string[] = [];
      broadcast.mockClear().mockImplementation(async raw => {
        const transaction = Transaction.fromRaw(hexToU8a(raw));
        sent.push(`0x${transaction.hash}`);
        return `0x${transaction.hash}`;
      });
      bitcoinStatus.mockClear().mockImplementation(async txid =>
        sent.includes(txid)
          ? {
              isConfirmed: false,
              argonBitcoinHeight: 500,
              transactionBlockHeight: 0,
              transactionBlockTime: 0,
            }
          : undefined,
      );
      const restoredOperation = new VaultCollect(
        restarted.myVault,
        restartedTracker,
        wallets,
        ExtrinsicType.VaultCollect,
      );
      await restoredOperation.load();
      const restoredInfo = restartedTracker.data.txInfos[0];
      await restoredInfo.waitForPostProcessing;
      expect(sent).toEqual([replacement.expectedTransactionId]);
      expect(await db.vaultsTable.getCompletedCollectTransactions()).toEqual(new Set([tx.id]));
      expect((await db.transactionsTable.fetchAll()).length).toBe(1);
      await restarted.myVault.refreshFinalizedBitcoinCosignState(client, 7);
      expect(sent).toHaveLength(1);
      expect(restarted.myVault.collectBuilder.getNotice()).toBeNull();

      // A finalized acceptance submitted elsewhere reaches the same continuation without a local attempt.
      proposals.set(11, makeRequest(3_000n));
      bitcoinStatus.mockClear();
      await restarted.myVault.refreshBitcoinCosigns();
      expect(bitcoinStatus).not.toHaveBeenCalled();
      expect(restarted.myVault.collectBuilder.getNotice()?.signatureCount).toBe(1);
      expect(sent).toHaveLength(1);
      proposals.delete(11);
      const external = makeRequest(3_000n);
      acceptances.set(11, {
        request: { ...external, expectedTransactionId: `0x${'ff'.repeat(32)}` },
        repaidBitcoinNetworkFee: external.bitcoinNetworkFee,
        acceptedAtBlockNumber: 102,
      });
      await restarted.myVault.refreshFinalizedBitcoinCosignState(client, 7);
      const beforeInvalid = sent.length;
      await expect(restarted.myVault.cosignBitcoinRollovers()).rejects.toThrow('does not match');
      expect(sent).toHaveLength(beforeInvalid);
      acceptances.set(11, {
        request: external,
        repaidBitcoinNetworkFee: external.bitcoinNetworkFee,
        acceptedAtBlockNumber: 102,
      });
      await restarted.myVault.refreshBitcoinCosigns();
      expect(sent).toEqual([replacement.expectedTransactionId, external.expectedTransactionId]);
      expect((await db.transactionsTable.fetchAll()).length).toBe(1);
      expect(restarted.myVault.collectBuilder.getNotice()).toBeNull();
      expect(
        await restarted.myVault.collectBuilder.buildPendingSubmission({
          client,
          finalizedClient: client,
          moveTo: AppsCore.MoveTo.VaultingSecurity,
        }),
      ).toBeUndefined();

      const retry = makeRequest(4_000n);
      acceptances.set(11, {
        request: retry,
        repaidBitcoinNetworkFee: retry.bitcoinNetworkFee,
        acceptedAtBlockNumber: 103,
      });
      await restarted.myVault.refreshFinalizedBitcoinCosignState(client, 7);
      // Accepted-only work must leave Collect's preparation queue before Bitcoin delivery can enter it.
      expect(await restarted.collect.collectVault({ moveTo: AppsCore.MoveTo.VaultingSecurity })).toBeUndefined();
      expect(sent).toContain(retry.expectedTransactionId);

      // One broadcast can succeed before another fails. Only the unfinished lock stays in the vault inbox.
      const secondLock = new AppsCore.BitcoinLock({
        ...lock,
        lockId: 13,
        fundingUtxos: [{ utxoRef: { txid: `0x${'13'.repeat(32)}`, vout: 0 }, satoshis: 10_000n }],
      });
      const secondSuccessor = new AppsCore.BitcoinLock({ ...successor, lockId: 14 });
      locks.set(13, secondLock);
      locks.set(14, secondSuccessor);
      const firstPending = makeRequest(4_500n);
      const secondPending = makeRequest(1_000n, secondLock, secondSuccessor);
      acceptances.set(11, {
        request: firstPending,
        repaidBitcoinNetworkFee: firstPending.bitcoinNetworkFee,
        acceptedAtBlockNumber: 104,
      });
      acceptances.set(13, {
        request: secondPending,
        repaidBitcoinNetworkFee: secondPending.bitcoinNetworkFee,
        acceptedAtBlockNumber: 104,
      });
      await restarted.myVault.refreshFinalizedBitcoinCosignState(client, 7);
      const deliverBroadcast = broadcast.getMockImplementation()!;
      broadcast.mockImplementationOnce(deliverBroadcast).mockRejectedValueOnce(new Error('Second Bitcoin outage'));
      await expect(restarted.myVault.cosignBitcoinRollovers()).rejects.toThrow('Second Bitcoin outage');
      expect(sent).toContain(firstPending.expectedTransactionId);
      expect(sent).not.toContain(secondPending.expectedTransactionId);
      expect(restarted.myVault.data.pendingRollovers.map(entry => entry.lock.lockId)).toEqual([13]);
      await restarted.myVault.cosignBitcoinRollovers();
      expect(sent).toContain(secondPending.expectedTransactionId);
      expect(restarted.myVault.data.pendingRollovers).toEqual([]);
      acceptances.delete(13);
      locks.delete(13);
      locks.delete(14);

      proposals.delete(11);
      acceptances.delete(11);
      successor.fundedSatoshis = 7_000n;
      successor.fundingUtxos = [{ utxoRef: { txid: `0x${'77'.repeat(32)}`, vout: 0 }, satoshis: 7_000n }];
      const settledLock = vi.spyOn(AppsCore.BitcoinLock, 'get').mockResolvedValue(successor);
      try {
        await expect(restarted.myVault.cosignBitcoinRollovers(submission.metadata.cosignedRollovers)).rejects.toThrow(
          'Cannot verify',
        );
        successor.fundingUtxos[0].utxoRef.txid = external.expectedTransactionId;
        const broadcastCount = sent.length;
        await restarted.myVault.cosignBitcoinRollovers(submission.metadata.cosignedRollovers);
        expect(sent).toHaveLength(broadcastCount);

        // A saved attempt can settle before the old lock receives new funding and another successor.
        const originalFunding = lock.fundingUtxos;
        lock.fundingUtxos = [{ utxoRef: { txid: `0x${'55'.repeat(32)}`, vout: 0 }, satoshis: 10_000n }];
        const laterSuccessor = new AppsCore.BitcoinLock({ ...successor, lockId: 15 });
        locks.set(15, laterSuccessor);
        const laterRequest = makeRequest(1_000n, lock, laterSuccessor);
        proposals.set(11, laterRequest);
        acceptances.set(11, {
          request: laterRequest,
          repaidBitcoinNetworkFee: laterRequest.bitcoinNetworkFee,
          acceptedAtBlockNumber: 105,
        });
        await restarted.myVault.cosignBitcoinRollovers(submission.metadata.cosignedRollovers);
        expect(sent).toHaveLength(broadcastCount);
        expect(sent).not.toContain(laterRequest.expectedTransactionId);
        lock.fundingUtxos = originalFunding;
      } finally {
        settledLock.mockRestore();
      }
    } finally {
      realSigner.mockRestore();
      broadcast.mockRestore();
      bitcoinStatus.mockRestore();
      getMany.mockRestore();
      getClient.mockRestore();
      getFinalized.mockRestore();
      await tracker.shutdown();
      await restartedTracker?.shutdown();
      await db.close();
    }
  },
);

it.each([
  { initialStatus: BitcoinReleaseStatus.SubmittingRequestOnArgon, hasFinalizedAttempt: false },
  { initialStatus: BitcoinReleaseStatus.WaitingForVaultCosign, hasFinalizedAttempt: false },
  { initialStatus: BitcoinReleaseStatus.WaitingForVaultCosign, hasFinalizedAttempt: true },
])(
  'waits for finalized orphan terms after restoring $initialStatus (local finalized attempt: $hasFinalizedAttempt)',
  async ({ initialStatus, hasFinalizedAttempt }) => {
    const db = await createTestDb();
    const mnemonic = 'test test test test test test test test test test test junk';
    const keys = createMockWalletKeys(mnemonic);
    const hdPath = "m/84'/1'/0'";
    const vaultKey = HDKey.fromMasterSeed(
      bip39.mnemonicToSeedSync(mnemonic),
      getBip32Version(BitcoinNetwork.Regtest),
    ).derive(hdPath);
    const currentLock = new AppsCore.BitcoinLock(
      createCurrentLock({
        lockId: 11,
        vaultId: 7,
        ownerAccount: keys.defaultArgonAddress,
        vaultPubkey: u8aToHex(vaultKey.deriveChild(0).publicKey),
        vaultClaimPubkey: u8aToHex(vaultKey.deriveChild(1).publicKey),
        ownerPubkey: u8aToHex(vaultKey.deriveChild(2).publicKey),
        vaultXpubSources: { parentFingerprint: vaultKey.identifier!.slice(0, 4), cosignHdIndex: 0, claimHdIndex: 1 },
      }),
    );
    currentLock.p2wshScriptHashHex = new CosignScript(currentLock, BitcoinNetwork.Regtest).calculateScriptPubkey();
    const toScriptPubkey = `0x0014${'42'.repeat(20)}`;
    const currentOrphan = {
      lockId: 11,
      vaultId: 7,
      satoshis: 10_000n,
      recordedArgonBlockNumber: 99,
      cosignRequest: {
        toScriptPubkey: hexToU8a(toScriptPubkey),
        bitcoinNetworkFee: 100n,
        createdAtArgonBlockNumber: 101,
      },
    };
    let requestFinalized = false;
    const finalizedApi = {
      query: { bitcoinLocks: { orphanedUtxosByAccount: async () => (requestFinalized ? currentOrphan : null) } },
    };
    const registry = getOfflineRegistry();
    const calls = decorateExtrinsics(registry, registry.metadata, 16);
    const orphanSubscriptions = new Set<() => void>();
    const client = {
      registry,
      tx: {
        bitcoinLocks: {
          requestOrphanedUtxoRelease: (...args: Parameters<typeof calls.bitcoinLocks.requestOrphanedUtxoRelease>) =>
            registry.createType('Extrinsic', { method: calls.bitcoinLocks.requestOrphanedUtxoRelease(...args) }),
        },
      },
      query: {
        bitcoinUtxos: { bitcoinNetwork: async () => ({ type: 'Regtest' }) },
        bitcoinLocks: {
          orphanedUtxosByAccount: Object.assign(async () => currentOrphan, {
            multi: async () => {
              const unsubscribe = () => {
                orphanSubscriptions.delete(unsubscribe);
              };
              orphanSubscriptions.add(unsubscribe);
              return unsubscribe;
            },
          }),
        },
      },
      rpc: { chain: { getBlockHash: async () => '0x65' } },
      at: async () => ({ query: { ticks: { currentTick: async () => 101 } } }),
    } as unknown as AppsCore.ArgonClient;
    const getClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue(client);
    const vaultSign = vi.spyOn(BitcoinSigner.prototype, 'vaultCosignPsbt');
    const broadcast = vi
      .spyOn(BitcoinMempool.prototype, 'broadcastTx')
      .mockImplementation(async raw => `0x${Transaction.fromRaw(hexToU8a(raw)).hash}`);
    const bitcoinStatus = vi.spyOn(BitcoinMempool.prototype, 'getTxStatus').mockResolvedValue(undefined);
    const bitcoinTip = vi.spyOn(BitcoinMempool.prototype, 'getTipHeight').mockResolvedValue(500);
    const affordability = vi
      .spyOn(AppsCore.TxSubmitter.prototype, 'canAfford')
      .mockResolvedValue({ canAfford: true, availableBalance: 1_000_000n, txFee: 1n });
    let myVault: MyVault | undefined;
    let tracker: AppsCoreTracker | undefined;
    try {
      await db.vaultsTable.insert({ id: 7, hdPath, createdAtBlockHeight: 1, isClosed: false });
      const pending = await db.bitcoinLocksTable.insertPending({
        uuid: 'orphan-finality-lock',
        vaultId: 7,
        securitizedSatoshis: 10_000n,
        hdPath: `${hdPath}/2`,
        cosignVersion: 'v1',
        network: 'regtest',
        status: BitcoinLockStatus.LockPendingFunding,
      });
      const lock = await db.bitcoinLocksTable.finalizePending({ uuid: pending.uuid, lock: currentLock });
      const input = await db.bitcoinUtxosTable.insert({
        lockId: 11,
        txid: `0x${'11'.repeat(32)}`,
        vout: 0,
        satoshis: 10_000n,
        network: 'regtest',
        status: BitcoinUtxoStatus.Orphaned,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        isOnArgonChain: true,
        firstSeenAt: new Date('2026-01-01T00:00:00Z'),
        firstSeenBitcoinHeight: 500,
      });
      const initial = createVault({ db, walletKeys: keys, finalizedApi });
      initial.myVault.bitcoinLocks.data.bitcoinNetwork = BitcoinNetwork.Regtest;
      initial.myVault.bitcoinLocks.utxoTracking.load([input]);
      await initial.myVault.bitcoinLocks.releases.createDepositRelease(input, {
        id: 'orphan-finality-return',
        sendId: 'orphan-finality-return',
        kind: BitcoinReleaseKind.Orphan,
        lockId: 11,
        status: initialStatus,
        inputUtxoIds: [input.id],
        toScriptPubkey,
        bitcoinNetworkFee: 100n,
        destinationSatoshis: 9_900n,
        changeSatoshis: 0n,
        vaultSignatures: [],
      });

      if (hasFinalizedAttempt) {
        const tx = await db.transactionsTable.insert({
          extrinsicHash: `0x${'66'.repeat(32)}`,
          extrinsicMethodJson: {},
          extrinsicType: ExtrinsicType.BitcoinOrphanedUtxoRelease,
          metadataJson: { releaseId: 'orphan-finality-return' },
          accountAddress: keys.defaultArgonAddress,
          submittedAtBlockHeight: 100,
          submittedAtTime: new Date('2026-01-01T00:00:00Z'),
          txNonce: 0,
        });
        await db.transactionsTable.recordInBlock(tx, {
          blockNumber: 101,
          blockHash: `0x${'65'.repeat(32)}`,
          blockTime: new Date('2026-01-01T00:00:01Z'),
          tip: 0n,
          feePlusTip: 1n,
          extrinsicIndex: 0,
          transactionEvents: [],
        });
        await db.transactionsTable.markFinalized(tx, { blockNumber: 101, blockTime: new Date('2026-01-01T00:00:01Z') });
      }

      // Restore both owners over the same database. The tracker has not loaded its local history yet.
      const blockWatch = Object.assign(initial.blockWatch, { start: async () => {} });
      tracker = new AppsCoreTracker(Promise.resolve(db), blockWatch as unknown as AppsCore.BlockWatch);
      ({ myVault } = createVault({ db, walletKeys: keys, finalizedApi, transactionTracker: tracker }));
      myVault.data.metadata = (await db.vaultsTable.get())!;
      myVault.data.createdVault = createTestVault({
        vaultId: 7,
        operatorAccountId: keys.vaultingAddress,
        delegateAccountId: null,
      });
      const bitcoinLocks = myVault.bitcoinLocks;
      bitcoinLocks.data.bitcoinNetwork = BitcoinNetwork.Regtest;
      bitcoinLocks.data.locksByLockId[11] = lock;
      bitcoinLocks.utxoTracking.load(await db.bitcoinUtxosTable.fetchByLockId(11));
      await bitcoinLocks.releases.load();
      const release = bitcoinLocks.releases.getById('orphan-finality-return')!;
      await bitcoinLocks.releases.syncOrphanCosignCounterSubscriptions(client);
      expect(orphanSubscriptions.size).toBe(initialStatus === BitcoinReleaseStatus.WaitingForVaultCosign ? 1 : 0);
      await bitcoinLocks.releases.reconcileDepositReleases(lock);
      expect(vaultSign).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
      expect(await db.bitcoinReleasesTable.getById(release.id)).toMatchObject({
        status: hasFinalizedAttempt
          ? BitcoinReleaseStatus.WaitingForVaultCosign
          : BitcoinReleaseStatus.SubmittingRequestOnArgon,
        vaultSignatures: [],
        toScriptPubkey,
        bitcoinNetworkFee: 100n,
        inputUtxoIds: [input.id],
      });
      const currentInput = bitcoinLocks.utxoTracking.getUtxoRecordById(input.id)!;
      expect(bitcoinLocks.releases.canRetryDepositReturn(currentInput)).toBe(!hasFinalizedAttempt);
      expect(orphanSubscriptions.size).toBe(hasFinalizedAttempt ? 1 : 0);
      if (!hasFinalizedAttempt) {
        const prepared = await new BitcoinOrphanRelease(bitcoinLocks, tracker).prepare({
          lock,
          record: currentInput,
          toScriptPubkey: release.toScriptPubkey,
          bitcoinNetworkFee: release.bitcoinNetworkFee,
          txSigner: await keys.getDefaultArgonSigner(),
          client,
        });
        expect(prepared.metadata.releaseId).toBe(release.id);
        expect(prepared.canAfford).toBe(true);
        expect(vaultSign).not.toHaveBeenCalled();
      }

      requestFinalized = true;
      await bitcoinLocks.releases.reconcileDepositReleases(lock);
      const stored = (await db.bitcoinReleasesTable.getById(release.id))!;
      expect(stored.status).toBe(BitcoinReleaseStatus.ConfirmingOnBitcoin);
      expect(stored.vaultSignatures).toHaveLength(1);
      expect(stored.vaultSignatures[0].length).toBeGreaterThan(64);
      expect(vaultSign).toHaveBeenCalledTimes(1);
      const signed = Transaction.fromRaw(hexToU8a(broadcast.mock.calls[0][0]));
      expect(stored.bitcoinTxid).toBe(`0x${signed.hash}`);
      expect(signed.getInput(0).finalScriptWitness!.length).toBeGreaterThan(2);
    } finally {
      await myVault?.bitcoinLocks.releases.shutdown();
      await tracker?.shutdown();
      affordability.mockRestore();
      vaultSign.mockRestore();
      broadcast.mockRestore();
      bitcoinStatus.mockRestore();
      bitcoinTip.mockRestore();
      getClient.mockRestore();
      await db.close();
    }
  },
);

function createVault(args?: {
  txInfos?: TransactionInfo[];
  transactionTracker?: TransactionTracker;
  finalizedHeight?: number;
  headerByHeight?: Record<number, string>;
  submitAndWatch?: ReturnType<typeof vi.fn>;
  trackTxResult?: ReturnType<typeof vi.fn>;
  historyByTxId?: Record<number, Partial<ITransactionStatusHistoryRecord>[]>;
  db?: Db | Record<string, unknown>;
  walletKeys?: ReturnType<typeof createMockWalletKeys>;
  ensureStoredEvents?: ReturnType<typeof vi.fn>;
  blockEvents?: unknown[];
  finalizedApi?: object;
  flexibleBonds?: ArgonBonds;
  linkFeeWallets?: LinkFeeWallets;
}) {
  const blockWatchEventOn = vi.fn(
    (_event: string, _callback: (headers: { blockNumber: number; blockHash: string }[]) => void | Promise<void>) =>
      vi.fn(),
  );
  const getBlockEvents = vi.fn(async () => args?.blockEvents ?? []);
  const getBlockEventsWithSpec = vi.fn(async () => ({
    api: args?.finalizedApi ?? {},
    events: args?.blockEvents ?? [],
    specVersion: 159,
  }));
  const blockWatch = {
    bestBlockHeader: { blockNumber: args?.finalizedHeight ?? 100, blockHash: '0x64' },
    finalizedBlockHeader: { blockNumber: args?.finalizedHeight ?? 100 },
    events: { on: blockWatchEventOn },
    getEvents: getBlockEvents,
    getEventsWithSpec: getBlockEventsWithSpec,
    getFinalizedApi: vi.fn(async () => args?.finalizedApi ?? {}),
    getLatestFinalizedSnapshot: vi.fn(async () => ({
      block: {
        blockNumber: args?.finalizedHeight ?? 100,
        blockHash: args?.headerByHeight?.[args?.finalizedHeight ?? 100] ?? '0x64',
      },
      api: args?.finalizedApi ?? runtimeClient({ registry: getOfflineRegistry(), query: {} }),
    })),
    getApi: vi.fn(async () => args?.finalizedApi ?? {}),
    getHeader: vi.fn(async (blockHeight: number) => {
      return {
        blockNumber: blockHeight,
        blockHash: args?.headerByHeight?.[blockHeight] ?? `0x${blockHeight.toString(16)}`,
        blockTime: Date.UTC(2026, 0, 1) + blockHeight * 60_000,
      };
    }),
  };
  const historyByTxId = args?.historyByTxId ?? {};
  const txInfos = args?.txInfos ?? [];
  const submitAndWatch = args?.submitAndWatch ?? vi.fn();
  const trackTxResult = args?.trackTxResult ?? vi.fn();
  const getTxAttemptState = vi.fn(async (txInfo: TransactionInfo, waitForConfirmations: number) => {
    const latestHistoryStatus = historyByTxId[txInfo.tx.id]?.at(-1)?.status;
    if (
      txInfo.tx.submissionErrorJson ||
      txInfo.tx.blockExtrinsicErrorJson ||
      txInfo.tx.status === TransactionStatus.Error ||
      txInfo.tx.status === TransactionStatus.TimedOutWaitingForBlock
    ) {
      return TxAttemptState.Replace;
    }

    if (
      latestHistoryStatus === TransactionHistoryStatus.Dropped ||
      latestHistoryStatus === TransactionHistoryStatus.Usurped ||
      latestHistoryStatus === TransactionHistoryStatus.Invalid
    ) {
      return TxAttemptState.Replace;
    }

    if (latestHistoryStatus === TransactionHistoryStatus.Retracted && txInfo.tx.txNonce != null) {
      for (const otherTxInfo of txInfos) {
        if (otherTxInfo.tx.id === txInfo.tx.id) continue;
        if (otherTxInfo.tx.accountAddress !== txInfo.tx.accountAddress) continue;
        if (otherTxInfo.tx.txNonce == null || otherTxInfo.tx.txNonce < txInfo.tx.txNonce) continue;

        if (otherTxInfo.tx.status === TransactionStatus.Finalized) {
          return TxAttemptState.Replace;
        }

        if (otherTxInfo.tx.status !== TransactionStatus.InBlock) {
          continue;
        }

        const { blockHeight, blockHash } = otherTxInfo.tx;
        if (blockHeight == null || !blockHash) {
          continue;
        }

        const header = await blockWatch.getHeader(blockHeight).catch(() => undefined);
        if (header?.blockHash === blockHash) {
          return TxAttemptState.Replace;
        }
      }
    }

    const finalizedHeight = blockWatch.finalizedBlockHeader.blockNumber;
    if (txInfo.tx.status === TransactionStatus.Submitted) {
      return finalizedHeight - txInfo.tx.submittedAtBlockHeight <= waitForConfirmations
        ? TxAttemptState.Pending
        : TxAttemptState.Replace;
    }

    if (txInfo.tx.status === TransactionStatus.InBlock) {
      const { blockHeight, blockHash } = txInfo.tx;
      if (blockHeight == null || !blockHash) {
        return TxAttemptState.Replace;
      }

      const header = await blockWatch.getHeader(blockHeight).catch(() => undefined);
      if (!header || header.blockHash === blockHash) {
        return TxAttemptState.Pending;
      }

      return finalizedHeight - blockHeight <= waitForConfirmations ? TxAttemptState.Pending : TxAttemptState.Replace;
    }

    if (txInfo.tx.status === TransactionStatus.Finalized) {
      return TxAttemptState.Finalized;
    }

    return TxAttemptState.Replace;
  });
  const transactionTracker =
    args?.transactionTracker ??
    ({
      data: {
        txInfos,
        txInfosByType: {},
      },
      load: vi.fn(async () => undefined),
      submitAndWatch,
      trackTxResult,
      ensureStoredEvents: args?.ensureStoredEvents ?? vi.fn(async () => undefined),
      findLatestTxInfo: vi.fn((matcher: (txInfo: TransactionInfo) => boolean) => {
        return txInfos.find(matcher);
      }),
      findLatestTxAttempt: vi.fn(async (params: Parameters<TransactionTracker['findLatestTxAttempt']>[0]) => {
        const extrinsicTypes = Array.isArray(params.extrinsicType) ? params.extrinsicType : [params.extrinsicType];
        const txInfo = txInfos.find(candidate => {
          return extrinsicTypes.includes(candidate.tx.extrinsicType) && (params.matches?.(candidate) ?? true);
        });
        if (!txInfo) return;

        return {
          txInfo,
          txAttemptState: await getTxAttemptState(txInfo, params.waitForConfirmations),
        };
      }),
      getTxAttemptState,
      createIntentForFollowOnTx: (parent: TransactionInfo) => parent.registerDeferredFollowOnTx(),
    } as unknown as TransactionTracker);
  const onFrameId = vi.fn((_callback: (frameId: number) => void) => ({ unsubscribe: vi.fn() }));
  const miningFrames = {
    blockWatch,
    onFrameId,
    currentFrameId: 12,
    load: vi.fn(async () => undefined),
    getForTick: vi.fn(() => 0),
    getFrameDate: vi.fn(() => new Date('2026-01-01T00:00:00Z')),
  } as unknown as MiningFrames;
  const walletKeys = args?.walletKeys ?? createMockWalletKeys();
  const bitcoinLocks = createStore({
    walletKeys,
    db: args?.db instanceof Db ? args.db : undefined,
    blockWatch: blockWatch as unknown as AppsCore.BlockWatch,
    transactionTracker,
  });
  const globalCouncil = {
    data: {
      isReady: true,
      councilSigner: undefined,
      pendingApprovals: [],
    },
    load: vi.fn(async () => undefined),
    refresh: vi.fn(async () => []),
    relayApprovedGatewayUpdates: vi.fn(async () => undefined),
    subscribe: vi.fn(async () => undefined),
    unsubscribe: vi.fn(),
    buildApprovePendingGatewayUpdateTxs: vi.fn(async () => []),
  } as {
    data: {
      isReady: boolean;
      councilSigner?: string;
      pendingApprovals: { approvalHash: string }[];
    };
    load: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
    relayApprovedGatewayUpdates: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
    unsubscribe: ReturnType<typeof vi.fn>;
    buildApprovePendingGatewayUpdateTxs: ReturnType<typeof vi.fn>;
  };
  const mintingAuthorities = {
    data: {
      isReady: true,
      authorities: [],
      pendingMintingAuthorizations: [],
      pendingMintingAuthorizeTxInfosByTransferId: new Map(),
    },
    load: vi.fn(async () => undefined),
    refresh: vi.fn(async () => []),
    authorize: vi.fn(async () => undefined),
    subscribe: vi.fn(async () => undefined),
    unsubscribe: vi.fn(),
  } as {
    data: {
      isReady: boolean;
      authorities: unknown[];
      pendingMintingAuthorizeTxInfosByTransferId: Map<string, unknown>;
      pendingMintingAuthorizations: Array<{
        authorityIndex: number;
        destinationSigningKey: string;
        transferId: string;
        authorizationHash: string;
        mintingAuthorityTip?: bigint;
        microgonCollateral: bigint;
        micronotCollateral: bigint;
      }>;
    };
    load: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
    authorize: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
    unsubscribe: ReturnType<typeof vi.fn>;
  };

  const myVault = new MyVault(
    Promise.resolve(
      args?.db ??
        ({
          transactionsTable: { fetchStatusHistory: vi.fn(async () => []) },
        } as any),
    ),
    {
      vaultsById: {},
      loadCurrentState: vi.fn(async () => undefined),
      requireRevenueHistory: vi.fn(async () => undefined),
      load: vi.fn(async () => undefined),
      operatorNamesByVaultId: {},
      subscribeToVault: vi.fn(async () => vi.fn()),
      subscribeToOperatorName: vi.fn(async () => vi.fn()),
      updateVaultRevenue: vi.fn(async () => undefined),
      applyRewardEconomics: vi.fn(),
      updateRewardConfig: vi.fn(async () => undefined),
    } as any,
    walletKeys,
    transactionTracker,
    bitcoinLocks,
    miningFrames,
    globalCouncil as any,
    mintingAuthorities as any,
    () => {
      if (!args?.flexibleBonds) throw new Error('Flexible-asset reads are not used by this fixture.');
      return args.flexibleBonds;
    },
    args?.linkFeeWallets ?? feeWalletLink,
  );

  return {
    myVault,
    collect: new EarningsCollect(
      myVault,
      transactionTracker,
      new WalletsForArgon({
        walletKeys,
        dbPromise: Promise.resolve(args?.db as Db),
        blockWatch: blockWatch as unknown as AppsCore.BlockWatch,
        currency: {} as AppsCore.Currency,
      }),
    ),
    blockWatch,
    blockWatchEventOn,
    getBlockEvents,
    getBlockEventsWithSpec,
    onFrameId,
    globalCouncil,
    mintingAuthorities,
    submitAndWatch,
    trackTxResult,
  };
}

function createTestVault(args: {
  vaultId: number;
  operatorAccountId: string;
  delegateAccountId: string | null;
}): Vault {
  const rawVault = getOfflineRegistry().createType<ArgonPrimitivesVault>('ArgonPrimitivesVault', {
    operatorAccountId: args.operatorAccountId,
    delegateAccountId: args.delegateAccountId,
    securitization: 0n,
    securitizationTarget: 0n,
    securitizationLocked: 0n,
    flexibleSecuritizationLocked: 0n,
    reservedSecuritizationSpace: 0n,
    securitizationPendingActivation: 0n,
    lockedSatoshis: 0n,
    ratioAdjustedSatoshis: 0n,
    flexibleRatioAdjustedSatoshis: 0n,
    securitizationReleaseSchedule: {},
    securitizationRatio: 1_000_000_000_000_000_000n,
    isClosed: false,
    terms: {
      bitcoinAnnualPercentRate: 0n,
      bitcoinBaseFee: 0n,
      treasuryProfitSharing: 0,
      treasuryBonusProfitSharing: 0,
    },
    pendingTerms: null,
    openedTick: 0n,
    operationalMinimumReleaseTick: null,
  });

  return new Vault(args.vaultId, toPlain(rawVault) as ConstructorParameters<typeof Vault>[1], 1_000);
}

function createMockTxResultTx() {
  const signedTx = {
    era: new TypeRegistry().createType('ExtrinsicEra', 0),
    hash: { toHex: () => '0xsigned' },
    method: { toHuman: () => ({ section: 'vaults', method: 'modifyFunding' }) },
    nonce: { toNumber: () => 9 },
    toHex: () => '0xsignedtx',
    send: vi.fn(async () => undefined),
  };
  return {
    signedTx,
    signAsync: vi.fn(async () => signedTx),
  };
}

function createTxInfo(overrides: Partial<ITransactionRecord>): TransactionInfo {
  const submittedAtTime = new Date('2026-01-01T00:00:00Z');
  const tx = {
    id: overrides.id ?? 1,
    status: overrides.status ?? TransactionStatus.Submitted,
    followOnTxId: overrides.followOnTxId,
    extrinsicHash: overrides.extrinsicHash ?? '0x1234',
    extrinsicMethodJson: overrides.extrinsicMethodJson ?? {},
    extrinsicType: overrides.extrinsicType ?? ExtrinsicType.VaultCosignBitcoinRelease,
    metadataJson: overrides.metadataJson ?? {},
    accountAddress: overrides.accountAddress ?? '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
    submittedAtTime: overrides.submittedAtTime ?? submittedAtTime,
    submittedAtBlockHeight: overrides.submittedAtBlockHeight ?? 100,
    submissionErrorJson: overrides.submissionErrorJson,
    txNonce: overrides.txNonce,
    txTip: overrides.txTip,
    txFeePlusTip: overrides.txFeePlusTip,
    blockHeight: overrides.blockHeight,
    blockHash: overrides.blockHash,
    blockTime: overrides.blockTime,
    blockExtrinsicIndex: overrides.blockExtrinsicIndex,
    blockExtrinsicEventsJson: overrides.blockExtrinsicEventsJson ?? [],
    blockExtrinsicErrorJson: overrides.blockExtrinsicErrorJson,
    finalizedHeadHeight: overrides.finalizedHeadHeight,
    finalizedHeadTime: overrides.finalizedHeadTime,
    isFinalized: overrides.isFinalized ?? overrides.status === TransactionStatus.Finalized,
    createdAt: overrides.createdAt ?? submittedAtTime,
    updatedAt: overrides.updatedAt ?? submittedAtTime,
  } satisfies ITransactionRecord;

  const txResult = new AppsCore.TxResult({
    signedHash: tx.extrinsicHash,
    method: tx.extrinsicMethodJson,
    nonce: tx.txNonce ?? 0,
    accountAddress: tx.accountAddress,
    submittedTime: tx.submittedAtTime,
    submittedAtBlockNumber: tx.submittedAtBlockHeight,
  });
  txResult.isFinalized = tx.isFinalized;
  return new TransactionInfo({ tx, txResult });
}
