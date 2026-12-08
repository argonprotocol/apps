import { Metadata, TypeRegistry } from '@polkadot/types';
import { decorateConstants } from '@polkadot/types/metadata/decorate';
import { getBundledMetadata, runtimeClient } from '@argonprotocol/runtime-client';
import type { ArgonClient } from '@argonprotocol/apps-core';
import type { WalletKeys } from '../lib/WalletKeys.ts';
import { expect, it, vi } from 'vitest';
import { Keyring, getOfflineRegistry, type PalletOperationalAccountsRewardsConfig } from '@argonprotocol/mainchain';
import {
  activateOperationalAccountSetup,
  ensureOperationalAccountRegistered,
  getOnboardingSetupStatus,
  getOperationalRewardsClaimAvailability,
  type IOperationalChainProgress,
  type IOperationalRewardConfig,
  isValidOperatorName,
  setOperationalProfileName,
  subscribeOperationalAccount,
} from '../lib/OperationalAccount.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import { OnboardingSetupStatus } from '../interfaces/IConfig.ts';
import { bigintCodec } from '../../core/__test__/helpers/codecs.ts';
import { TxAttemptState } from '../lib/TransactionTracker.ts';
import { normalizeOperatorNameInput } from '../lib/Utils.ts';

const appsCoreMocks = vi.hoisted(() => ({
  getVaultByOperator: vi.fn(),
}));

it.each([161, 162])('limits claimable operational rewards to runtime %s marketing funds', async spec => {
  const registry = spec === 162 ? getOfflineRegistry() : new TypeRegistry();
  const metadata = new Metadata(
    registry,
    spec === 162
      ? { metadata: { V16: registry.metadata } }
      : Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-161'))![1],
  );
  registry.setMetadata(metadata);
  let available = 2_500_000n;
  const treasury = {
    rewardReserves: async () =>
      registry.createType('PalletTreasuryRewardReserveBalances', {
        // Both versions expose this ledger;161 claims still use the bank account.
        marketing: spec === 162 ? available : 99_000_000n,
        liquidityBuys: 99_000_000n,
      }),
  };
  const client = runtimeClient({
    registry,
    consts: decorateConstants(registry, metadata.asLatest, metadata.version),
    query: {
      treasury,
      system: { account: async () => registry.createType('FrameSystemAccountInfo', { data: { free: available } }) },
      operationalAccounts: {
        operationalAccounts: async () =>
          registry.createType('Option<PalletOperationalAccountsOperationalAccount>', {
            rewardsEarnedAmount: 8_000_000n,
            rewardsCollectedAmount: 1_000_000n,
          }),
      },
    },
  }) as unknown as ArgonClient;
  const walletKeys = {
    operationalAddress: registry.createType('AccountId32', new Uint8Array(32).fill(7)).toString(),
  } as WalletKeys;
  expect(await getOperationalRewardsClaimAvailability(walletKeys, client)).toMatchObject({
    pendingRewards: 7_000_000n,
    treasuryReserves: 2_500_000n,
    claimableNow: 2_000_000n,
  });
  available = 0n;
  expect((await getOperationalRewardsClaimAvailability(walletKeys, client)).claimableNow).toBe(0n);
  available = 9_000_000n;
  expect((await getOperationalRewardsClaimAvailability(walletKeys, client)).claimableNow).toBe(7_000_000n);
});

vi.mock('@argonprotocol/apps-core', async importOriginal => ({
  ...(await importOriginal()),
  getVaultByOperator: appsCoreMocks.getVaultByOperator,
}));

function createOperationalAccount(name: string) {
  return { name: name ? new TextEncoder().encode(name) : null };
}

it.each([
  {
    operation: 'a vault',
    hasMiningSeats: false,
    hasVault: true,
    isServerInstalled: true,
    operatorName: 'OperatorOne',
    expected: OnboardingSetupStatus.Finished,
  },
  {
    operation: 'mining seats',
    hasMiningSeats: true,
    hasVault: false,
    isServerInstalled: true,
    operatorName: 'OperatorOne',
    expected: OnboardingSetupStatus.Finished,
  },
  {
    operation: 'no active operation',
    hasMiningSeats: false,
    hasVault: false,
    isServerInstalled: true,
    operatorName: 'OperatorOne',
    expected: OnboardingSetupStatus.Checklist,
  },
])('derives onboarding recovery with $operation', params => {
  const status = getOnboardingSetupStatus({
    hasOnboardingHistory: true,
    hasMiningSeats: params.hasMiningSeats,
    hasVault: params.hasVault,
    isServerInstalled: params.isServerInstalled,
    operatorName: params.operatorName,
  });

  expect(status).toBe(params.expected);
});

it('keeps onboarding at the blank slate without authoritative chain history', () => {
  const status = getOnboardingSetupStatus({
    hasOnboardingHistory: false,
    hasMiningSeats: false,
    hasVault: false,
    isServerInstalled: false,
    operatorName: '',
  });

  expect(status).toBe(OnboardingSetupStatus.None);
});

it.each(['Vault', 'FamilyVault', 'VAULTTeam'])('reserves %s from operator names', name => {
  expect(isValidOperatorName(name)).toBe(false);
});

it.each([
  { input: 'argon family!', expected: 'Argonfamily' },
  { input: 'A_rg-on', expected: 'Argon' },
  { input: 'OperatorName123456789', expected: 'OperatorName123456' },
])('normalizes $input while editing an operator name', ({ input, expected }) => {
  expect(normalizeOperatorNameInput(input)).toBe(expected);
});

it('submits a current-runtime profile name with a funded linked signer', async () => {
  const keyring = new Keyring({ type: 'sr25519' });
  const vaulting = keyring.addFromUri('//ProfileVault');
  const tx = { kind: 'set-operational-name' };
  const setName = vi.fn().mockReturnValue(tx);
  Object.assign(setName, { meta: {} });
  const client = {
    query: {
      operationalAccounts: {
        operationalAccounts: vi.fn().mockResolvedValue(null),
      },
    },
    tx: {
      operationalAccounts: { setName },
    },
  };
  const transactionTracker = {
    load: vi.fn(),
    findLatestTxAttempt: vi.fn(),
    submitAndWatch: vi.fn().mockResolvedValue({ tx: { id: 1 } }),
  };
  const walletKeys = {
    operationalAddress: 'operator',
    getVaultingSigner: vi.fn().mockResolvedValue(vaulting),
  };

  const txInfo = await setOperationalProfileName({
    transactionTracker: transactionTracker as any,
    walletKeys: walletKeys as any,
    name: 'OperatorOne',
    client: client as any,
  });

  expect(setName).toHaveBeenCalledWith('OperatorOne');
  expect(transactionTracker.submitAndWatch).toHaveBeenCalledWith({
    tx,
    txSigner: vaulting,
    useLatestNonce: true,
    extrinsicType: ExtrinsicType.OperationalSetProfileName,
    metadata: { operatorName: 'OperatorOne' },
  });
  expect(txInfo).toEqual({ tx: { id: 1 } });
});

it('resumes a pending profile name after restart without submitting it again', async () => {
  const pending = {
    tx: {
      extrinsicType: ExtrinsicType.OperationalSetProfileName,
      metadataJson: { operatorName: 'OperatorOne' },
    },
  };
  const setName = vi.fn();
  const client = {
    query: {
      operationalAccounts: {
        operationalAccounts: vi.fn().mockResolvedValue(null),
      },
    },
    tx: {
      operationalAccounts: { setName },
    },
  };
  const transactionTracker = {
    load: vi.fn(),
    findLatestTxAttempt: vi.fn().mockResolvedValue({
      txInfo: pending,
      txAttemptState: TxAttemptState.Pending,
    }),
    submitAndWatch: vi.fn(),
  };
  const walletKeys = {
    operationalAddress: 'operator',
    getVaultingSigner: vi.fn(),
  };

  const txInfo = await setOperationalProfileName({
    transactionTracker: transactionTracker as any,
    walletKeys: walletKeys as any,
    name: 'OperatorOne',
    client: client as any,
  });

  expect(txInfo).toBe(pending);
  expect(setName).not.toHaveBeenCalled();
  expect(transactionTracker.submitAndWatch).not.toHaveBeenCalled();
  expect(walletKeys.getVaultingSigner).not.toHaveBeenCalled();
});

it('uses the finalized operator profile before repairing an underfunded delegate', async () => {
  const profileTransaction = { tx: { id: 1 } };
  const delegateTransaction = { tx: { id: 2 } };
  const account = vi
    .fn()
    .mockResolvedValueOnce({ data: { free: 999_978n } })
    .mockResolvedValueOnce({ data: { free: 1_500_000n } });
  const client = {
    query: {
      operationalAccounts: {
        operationalAccounts: vi.fn().mockResolvedValue(createOperationalAccount('OperatorOne')),
      },
      system: { account },
    },
    tx: {
      operationalAccounts: {},
    },
  };
  const createdVault = {
    vaultId: 7,
    delegateAccountId: 'delegate',
  };
  const finalizedVault = { ...createdVault };
  const load = vi.fn();
  const myVault = {
    createdVault,
    vaults: { operatorNamesByVaultId: { 7: 'OperatorOne' } },
    load,
    setupVaultInviteProfile: vi.fn().mockResolvedValue(profileTransaction),
    ensureVaultDelegateReady: vi.fn().mockResolvedValue(delegateTransaction),
  };
  const transactionTracker = { load: vi.fn() };
  const walletKeys = {
    vaultingAddress: 'vaulting',
    getVaultDelegateSigner: vi.fn().mockResolvedValue({ address: 'delegate' }),
  };
  const transactions: unknown[] = [];
  appsCoreMocks.getVaultByOperator
    .mockResolvedValueOnce(finalizedVault)
    .mockRejectedValueOnce(new Error('Archive RPC unavailable'));

  const setup = await activateOperationalAccountSetup({
    client: client as any,
    myVault: myVault as any,
    transactionTracker: transactionTracker as any,
    walletKeys: walletKeys as any,
    operatorName: 'OperatorOne',
    onTransaction: async transaction => {
      transactions.push(transaction);
    },
  });

  expect(setup).toEqual({
    operatorName: 'OperatorOne',
    vaultDelegateIsReady: true,
  });
  expect(transactions).toEqual([profileTransaction, delegateTransaction]);
});

it('restores a finalized operator name transaction when the profile query initially lags', async () => {
  const profileTransaction = {
    tx: {
      id: 1,
      metadataJson: { operatorName: 'OperatorOne' },
    },
  };
  let savedOperatorName = '';
  const client = {
    query: {
      operationalAccounts: {
        operationalAccounts: vi.fn(async () => createOperationalAccount(savedOperatorName)),
      },
      system: {
        account: vi.fn().mockResolvedValue({ data: { free: 1_500_000n } }),
      },
    },
    tx: {
      operationalAccounts: {},
    },
  };
  const createdVault = {
    vaultId: 7,
    delegateAccountId: 'delegate',
  };
  const myVault = {
    createdVault,
    vaults: { operatorNamesByVaultId: {} },
    load: vi.fn(),
    setupVaultInviteProfile: vi.fn(async ({ operatorName }) => {
      savedOperatorName = operatorName;
      return profileTransaction;
    }),
    ensureVaultDelegateReady: vi.fn(),
  };
  const transactionTracker = {
    load: vi.fn(),
    findLatestTxAttempt: vi.fn(async ({ extrinsicType }) => {
      if (extrinsicType !== ExtrinsicType.VaultSetBitcoinLockDelegate) return;

      return {
        txInfo: profileTransaction,
        txAttemptState: TxAttemptState.Finalized,
      };
    }),
  };
  const walletKeys = {
    vaultingAddress: 'vaulting',
    getVaultDelegateSigner: vi.fn().mockResolvedValue({ address: 'delegate' }),
  };
  appsCoreMocks.getVaultByOperator.mockRejectedValue(new Error('Archive RPC unavailable'));

  const setup = await activateOperationalAccountSetup({
    client: client as any,
    myVault: myVault as any,
    transactionTracker: transactionTracker as any,
    walletKeys: walletKeys as any,
    operatorName: '',
    onTransaction: async () => undefined,
  });

  expect(setup).toEqual({
    operatorName: 'OperatorOne',
    vaultDelegateIsReady: true,
  });
});

it.each([undefined, 2])('submits funded treasury registration with proof version %s', async proofVersion => {
  const keyring = new Keyring({ type: 'sr25519' });
  const operational = keyring.addFromUri('//Operational');
  const defaultArgon = keyring.addFromUri('//DefaultArgon');
  const miningBot = keyring.addFromUri('//MiningBot');
  const tx = {
    paymentInfo: vi.fn().mockResolvedValue({
      partialFee: bigintCodec(25n),
    }),
  };
  const client = {
    registry: getOfflineRegistry(),
    genesisHash: new Uint8Array(32),
    raw: {
      consts: {
        operationalAccounts:
          proofVersion === undefined
            ? {}
            : { registrationProofVersion: getOfflineRegistry().createType('u8', proofVersion) },
      },
    },
    query: {
      operationalAccounts: {
        operationalAccounts: vi.fn().mockResolvedValue(null),
        encryptedServerByDownstreamAccount: vi.fn(),
      },
    },
    tx: {
      operationalAccounts: {
        register: vi.fn().mockReturnValue(tx),
      },
    },
  };
  const transactionTracker = {
    load: vi.fn(),
    findLatestTxAttempt: vi.fn(),
    submitAndWatch: vi.fn().mockResolvedValue({ tx: { id: 1 } }),
  };
  const walletKeys = {
    operationalAddress: operational.address,
    getOperationalSigner: vi.fn().mockResolvedValue(operational),
    getOperationalEncryptionKeypair: vi.fn().mockResolvedValue(new Uint8Array(32)),
    getVaultingSigner: vi.fn().mockResolvedValue(defaultArgon),
    getDefaultArgonSigner: vi.fn().mockResolvedValue(defaultArgon),
    getMiningBotSigner: vi.fn().mockResolvedValue(miningBot),
    getTreasurySigner: vi.fn().mockResolvedValue(defaultArgon),
  };

  const txInfo = await ensureOperationalAccountRegistered({
    transactionTracker: transactionTracker as any,
    walletKeys: walletKeys as any,
    accessProof: null,
    availableMicrogons: 25n,
    client: client as any,
  });

  expect(tx.paymentInfo).toHaveBeenCalledWith(defaultArgon.address);
  expect(client.tx.operationalAccounts.register).toHaveBeenCalledWith({
    V1: expect.objectContaining({
      accessProof: null,
    }),
  });
  expect(transactionTracker.submitAndWatch).toHaveBeenCalledWith({
    tx,
    txSigner: defaultArgon,
    useLatestNonce: true,
    extrinsicType: ExtrinsicType.OperationalRegister,
  });
  expect(txInfo).toEqual({ tx: { id: 1 } });
});

it('waits for more treasury funds before submitting operational registration', async () => {
  const keyring = new Keyring({ type: 'sr25519' });
  const operational = keyring.addFromUri('//Operational2');
  const defaultArgon = keyring.addFromUri('//DefaultArgon2');
  const miningBot = keyring.addFromUri('//MiningBot2');
  const tx = {
    paymentInfo: vi.fn().mockResolvedValue({
      partialFee: bigintCodec(25n),
    }),
  };
  const client = {
    registry: getOfflineRegistry(),
    genesisHash: new Uint8Array(32),
    raw: { consts: { operationalAccounts: { registrationProofVersion: getOfflineRegistry().createType('u8', 2) } } },
    query: {
      operationalAccounts: {
        operationalAccounts: vi.fn().mockResolvedValue(null),
        encryptedServerByDownstreamAccount: vi.fn(),
      },
    },
    tx: {
      operationalAccounts: {
        register: vi.fn().mockReturnValue(tx),
      },
    },
  };
  const transactionTracker = {
    load: vi.fn(),
    findLatestTxAttempt: vi.fn(),
    submitAndWatch: vi.fn(),
  };
  const walletKeys = {
    operationalAddress: operational.address,
    getOperationalSigner: vi.fn().mockResolvedValue(operational),
    getOperationalEncryptionKeypair: vi.fn().mockResolvedValue(new Uint8Array(32)),
    getVaultingSigner: vi.fn().mockResolvedValue(defaultArgon),
    getDefaultArgonSigner: vi.fn().mockResolvedValue(defaultArgon),
    getMiningBotSigner: vi.fn().mockResolvedValue(miningBot),
    getTreasurySigner: vi.fn().mockResolvedValue(defaultArgon),
  };

  const txInfo = await ensureOperationalAccountRegistered({
    transactionTracker: transactionTracker as any,
    walletKeys: walletKeys as any,
    accessProof: null,
    availableMicrogons: 24n,
    client: client as any,
  });

  expect(tx.paymentInfo).toHaveBeenCalledWith(defaultArgon.address);
  expect(client.tx.operationalAccounts.register).toHaveBeenCalledWith({
    V1: expect.objectContaining({
      accessProof: null,
    }),
  });
  expect(transactionTracker.submitAndWatch).not.toHaveBeenCalled();
  expect(txInfo).toBeUndefined();
});
it('refreshes mounted certification progress from positions and retries without losing valid progress', async () => {
  const registry = new TypeRegistry();
  const metadata = new Metadata(
    registry,
    Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-160'))![1],
  );
  registry.setMetadata(metadata);
  const consts = decorateConstants(registry, metadata.asLatest, metadata.version);
  const vaultAccount = new Uint8Array(32).fill(0x11);
  const operatorAccount = new Uint8Array(32).fill(0x22);
  const walletKeys = {
    operationalAddress: registry.createType('AccountId32', operatorAccount).toString(),
    vaultingAddress: registry.createType('AccountId32', vaultAccount).toString(),
  } as WalletKeys;
  const account = registry.createType('Option<PalletOperationalAccountsOperationalAccount>', {
    vaultAccount,
    miningAccount: vaultAccount,
    encryptionPubkey: vaultAccount,
    accountBitcoinAmount: 500_000_000n,
    accountVaultBondAmount: 200_000_000n,
  });
  let position = registry.createType('Option<PalletTreasuryPositionsPosition>', {
    bondPrincipal: 2_500_000_000n,
    quantities: { fissionLiquidity: 1_000_000_000n },
  });
  let multiCallback: ((values: unknown[]) => void) | undefined;
  let decorated: (() => void) | undefined;
  let activationReward = 500_000_000n;
  const raw = {
    consts,
    query: {
      operationalAccounts: {
        rewards: vi.fn(async () =>
          registry.createType<PalletOperationalAccountsRewardsConfig>('PalletOperationalAccountsRewardsConfig', {
            operationalCertificationReward: activationReward,
            operationalCertificationBonusReward: 5_000_000_000n,
          }),
        ),
        operationalAccounts: vi.fn(async (_id: string, callback?: (value: typeof account) => void) => {
          if (!callback) return account;
          callback(account);
          return () => {};
        }),
      },
      treasuryPositions: { positionsByAccount: async () => position },
    },
    queryMulti: vi.fn(async (_calls: unknown[], callback: (values: unknown[]) => void) => {
      multiCallback = callback;
      callback([account, position]);
      return () => {};
    }),
    on: vi.fn((_event, callback) => {
      decorated = callback;
    }),
    off: vi.fn(),
  };
  const observed: { progress: IOperationalChainProgress; config: IOperationalRewardConfig }[] = [];
  vi.useFakeTimers();
  const startupError = vi.spyOn(console, 'error').mockImplementation(() => {});
  raw.query.operationalAccounts.rewards.mockRejectedValueOnce(new Error('temporary startup configuration failure'));
  const subscription = subscribeOperationalAccount(
    walletKeys,
    (progress, config) => observed.push({ progress, config }),
    runtimeClient(raw) as unknown as ArgonClient,
  );
  await vi.advanceTimersByTimeAsync(1);
  expect(observed).toEqual([]);
  await vi.advanceTimersByTimeAsync(5_000);
  const stop = await subscription;
  startupError.mockRestore();
  vi.useRealTimers();
  expect(observed.at(-1)?.progress.hasBitcoinLock).toBe(false);
  expect(observed.at(-1)?.progress.hasTreasuryBondParticipation).toBe(true);
  expect(observed.at(-1)?.config.treasuryMinimumBitcoin).toBe(2_500_000_000n);
  expect(observed.at(-1)?.config.treasuryBitcoinTargetMicrogons).toBe(2_500_000_000n);

  position = registry.createType('Option<PalletTreasuryPositionsPosition>', {
    bondPrincipal: 2_500_000_000n,
    quantities: { fissionLiquidity: 2_475_000_000n },
  });
  multiCallback!([account, position]);
  expect(observed.at(-1)?.progress.hasBitcoinLock).toBe(true);

  const previousCallback = multiCallback!;
  expect(observed.at(-1)?.config.operationalActivationReward).toBe(500_000_000n);
  activationReward = 600_000_000n;
  decorated!();
  await vi.waitFor(() => expect(observed.at(-1)?.config.operationalActivationReward).toBe(600_000_000n));
  previousCallback([account, registry.createType('Option<PalletTreasuryPositionsPosition>', null)]);
  expect(observed.at(-1)?.progress.hasBitcoinLock).toBe(true);

  vi.useFakeTimers();
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    raw.query.operationalAccounts.rewards.mockRejectedValueOnce(new Error('temporary configuration failure'));
    decorated!();
    await vi.advanceTimersByTimeAsync(1);
    expect(observed.at(-1)?.progress.hasBitcoinLock).toBe(true);
    position = registry.createType('Option<PalletTreasuryPositionsPosition>', null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(observed.at(-1)?.progress.hasBitcoinLock).toBe(false);
    expect(observed.at(-1)?.progress.hasTreasuryBondParticipation).toBe(false);
    stop();
    multiCallback!([
      account,
      registry.createType('Option<PalletTreasuryPositionsPosition>', {
        bondPrincipal: 9_000_000_000n,
        quantities: { fissionLiquidity: 9_000_000_000n },
      }),
    ]);
    expect(observed.at(-1)?.progress.hasBitcoinLock).toBe(false);
  } finally {
    stop();
    consoleError.mockRestore();
    vi.useRealTimers();
  }
});
