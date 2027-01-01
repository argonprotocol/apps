import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import { beforeAll, expect, it, vi } from 'vitest';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { getOfflineRegistry, Keyring } from '@argonprotocol/mainchain';
import { blake2AsU8a, cryptoWaitReady, signatureVerify } from '@polkadot/util-crypto';
import type { ArgonClient } from '../src/MainchainClients.js';
import { buildOperationalRegistration } from '../src/OperationalRegistration.js';
import { TxSigner } from '../src/TxSigner.js';

beforeAll(cryptoWaitReady);

it.each([1, 2, 4])('stops unsupported proof version %s before signing or constructing a transaction', async version => {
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

it.each(['1.8.4', undefined])('encodes signup consent with runtime source %s', async source => {
  const { decorateExtrinsics } = await import('@polkadot/types/metadata/decorate');
  const { runtimeClient } = await import('@argonprotocol/runtime-client');
  const { createAccountSecuritySigningPayload } = await import('@argonprotocol/mainchain');
  const registry = source ? new TypeRegistry() : getOfflineRegistry();
  if (source)
    registry.setMetadata(new Metadata(registry, JSON.parse((await readRuntimeSource(source)).metadataSource!).result));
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
