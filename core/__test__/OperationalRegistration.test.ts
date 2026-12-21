import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import { beforeAll, expect, it, vi } from 'vitest';
import { Metadata, TypeRegistry } from '@polkadot/types';
import type { PreviousRuntimeSpec } from '../src/runtimeCompatibility.js';
import { getOfflineRegistry, Keyring } from '@argonprotocol/mainchain';
import { compactAddLength, stringToU8a, u8aConcat, u8aToHex } from '@polkadot/util';
import { blake2AsU8a, cryptoWaitReady, decodeAddress, signatureVerify } from '@polkadot/util-crypto';
import type { ArgonClient } from '../src/MainchainClients.js';
import { buildOperationalRegistration } from '../src/OperationalRegistration.js';
import { createOperationalAccessProof } from '../src/OperationalAccessProof.js';
import { TxSigner } from '../src/TxSigner.js';

beforeAll(cryptoWaitReady);

it.each([false, true])('signs the exact chain and registration, with invite = %s', async withInvite => {
  const keyring = new Keyring({ type: 'sr25519' });
  const operational = keyring.addFromSeed(new Uint8Array(32).fill(11));
  const vault = keyring.addFromSeed(new Uint8Array(32).fill(12));
  const mining = keyring.addFromSeed(new Uint8Array(32).fill(13));
  const upstream = keyring.addFromSeed(new Uint8Array(32).fill(14));
  const registry = new TypeRegistry();
  const metadata = new Metadata(registry, JSON.parse((await readRuntimeSource('1.8.2')).metadataSource!).result);
  registry.setMetadata(metadata);
  const genesis = new Uint8Array(32).fill(15);
  const encryption = new Uint8Array(32).fill(16);
  const register = vi.fn();
  const client = {
    registry,
    genesisHash: genesis,
    raw: { consts: { operationalAccounts: { registrationProofVersion: registry.createType('u8', 2) } } },
    tx: { operationalAccounts: { register } },
  } as unknown as ArgonClient;
  const accessProof = withInvite ? createOperationalAccessProof(upstream, operational.address) : null;
  await buildOperationalRegistration({
    client,
    operationalAccount: new TxSigner(operational),
    vaultAccount: new TxSigner(vault),
    miningAccount: new TxSigner(mining),
    encryptionPubkey: encryption,
    accessProof,
  });
  const registration = registry.createType<PreviousRuntimeSpec.PalletOperationalAccountsRegistration>(
    'PalletOperationalAccountsRegistration',
    register.mock.calls[0][0],
  ).asV1;

  // Independent SCALE bytes, rather than the producer's tuple encoder.
  const domain = compactAddLength(stringToU8a('argon/operational-registration/v2'));
  const upstreamBytes = withInvite ? u8aConcat(new Uint8Array([1]), upstream.publicKey) : new Uint8Array([0]);
  const payload = u8aConcat(
    domain,
    genesis,
    operational.publicKey,
    vault.publicKey,
    mining.publicKey,
    encryption,
    upstreamBytes,
  );
  const digest = blake2AsU8a(payload, 256);
  const signature = registration.operationalAccountProof.signature.toU8a();
  expect(signatureVerify(digest, signature, operational.publicKey).isValid).toBe(true);
  expect(registration.operationalAccount.toString()).toBe(operational.address);
  expect(registration.vaultAccount.toString()).toBe(vault.address);
  expect(registration.miningAccount.toString()).toBe(mining.address);
  expect(registration.encryptionPubkey.toU8a()).toEqual(encryption);
  expect(registration.accessProof.isSome).toBe(withInvite);

  for (const offset of [
    domain.length,
    domain.length + 32,
    domain.length + 64,
    domain.length + 96,
    domain.length + 128,
    payload.length - 1,
  ]) {
    const substituted = payload.slice();
    substituted[offset] ^= 1;
    expect(signatureVerify(blake2AsU8a(substituted, 256), signature, operational.publicKey).isValid).toBe(false);
  }
  const oldOwnerPayload = registry
    .createType('(Bytes,AccountId,AccountId)', [
      u8aToHex(stringToU8a('operational_primary_account')),
      operational.address,
      operational.address,
    ])
    .toU8a();
  expect(signatureVerify(blake2AsU8a(oldOwnerPayload, 256), signature, operational.publicKey).isValid).toBe(false);

  for (const [account, proof, role] of [
    [vault, registration.vaultAccountProof, 'operational_vault_account'],
    [mining, registration.miningAccountProof, 'operational_mining_account'],
  ] as const) {
    const rolePayload = u8aConcat(
      compactAddLength(stringToU8a(role)),
      decodeAddress(operational.address),
      account.publicKey,
    );
    expect(signatureVerify(blake2AsU8a(rolePayload, 256), proof.signature.toU8a(), account.publicKey).isValid).toBe(
      true,
    );
  }
});

it.each([1, 4])('stops unsupported proof version %s before signing or constructing a transaction', async version => {
  const registry = getOfflineRegistry();
  const register = vi.fn();
  const client = {
    registry,
    raw: {
      consts: {
        operationalAccounts: { registrationProofVersion: registry.createType('u8', version) },
      },
    },
    tx: { operationalAccounts: { register } },
  } as unknown as ArgonClient;
  const signer = new TxSigner(new Keyring({ type: 'sr25519' }).addFromUri('//RegistrationVersion'));
  await expect(
    buildOperationalRegistration({
      client,
      operationalAccount: signer,
      vaultAccount: signer,
      miningAccount: signer,
      encryptionPubkey: new Uint8Array(32),
      accessProof: null,
    }),
  ).rejects.toThrow('Update the app');
  expect(register).not.toHaveBeenCalled();
});

it('encodes one signup package with consent from every primary and known fee wallet', async () => {
  const { decorateExtrinsics } = await import('@polkadot/types/metadata/decorate');
  const { runtimeClient } = await import('@argonprotocol/runtime-client');
  const { createAccountSecuritySigningPayload } = await import('@argonprotocol/mainchain');
  const registry = getOfflineRegistry();
  const calls = decorateExtrinsics(registry, registry.metadata, 15);
  const keyring = new Keyring({ type: 'sr25519' });
  const wallets = [11, 12, 13, 14, 15].map(value => new TxSigner(keyring.addFromSeed(new Uint8Array(32).fill(value))));
  const [operationalAccount, vaultAccount, miningAccount, ...linkedAccounts] = wallets;
  const genesisHash = registry.createType('Hash', new Uint8Array(32).fill(16));
  const runtimeVersion = registry.createType('RuntimeVersion', { specVersion: 165, transactionVersion: 8 });
  const client = runtimeClient({
    registry,
    genesisHash,
    runtimeVersion,
    consts: { operationalAccounts: { registrationProofVersion: registry.createType('u8', 3) } },
    tx: {
      operationalAccounts: {
        register: (...args: Parameters<typeof calls.operationalAccounts.register>) =>
          registry.createType('Extrinsic', calls.operationalAccounts.register(...args)),
      },
    },
    query: {
      accountSecurity: {
        managedWalletOwnerByAccount: async () => null,
        registrations: { multi: async (groups: readonly string[]) => groups.map(() => null) },
        nextNonce: async () => 7n,
      },
      operationalAccounts: { operationalAccounts: async () => null, operationalAccountBySubAccount: async () => null },
    },
    rpc: { chain: { getHeader: async () => ({ number: registry.createType('u32', 100) }) } },
  }) as unknown as ArgonClient;
  const tx = await buildOperationalRegistration({
    client,
    operationalAccount,
    vaultAccount,
    miningAccount,
    linkedAccounts,
    encryptionPubkey: new Uint8Array(32).fill(17),
    accessProof: null,
  });
  const registration = registry.createType<import('@polkadot/types/lookup').PalletOperationalAccountsRegistration>(
    'PalletOperationalAccountsRegistration',
    tx.method.args[0],
  ).asV2;
  expect(registration.consent.linkedAccounts.map(account => account.toString())).toEqual(
    linkedAccounts.map(wallet => wallet.address),
  );
  expect(registration.consent.authorization.group.toString()).toBe(vaultAccount.address);
  expect(registration.consent.authorization.nonce.toBigInt()).toBe(7n);
  expect(registration.consent.approvals.map(approval => approval.signer.toString())).toEqual(
    wallets.map(wallet => wallet.address),
  );
  for (const [index, approval] of registration.consent.approvals.entries()) {
    const wallet = wallets[index];
    const payload = createAccountSecuritySigningPayload(
      client.raw,
      wallet.address,
      registry.createType('Call', tx.method),
    );
    const bytes = registry.createType('ExtrinsicPayload', payload, { version: 4 }).toU8a({ method: true });
    expect(
      signatureVerify(bytes.length > 256 ? blake2AsU8a(bytes) : bytes, approval.signature.toU8a(), wallet.publicKey)
        .isValid,
    ).toBe(true);
  }
});
