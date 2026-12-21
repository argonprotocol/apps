import { describe, expect, it } from 'vitest';
import { getOfflineRegistry, Keyring } from '@argonprotocol/mainchain';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { decorateExtrinsics } from '@polkadot/types/metadata/decorate';
import type { PalletAccountSecurityApproval, PalletAccountSecurityAuthorization } from '@polkadot/types/lookup';
import { blake2AsU8a, cryptoWaitReady, signatureVerify } from '@polkadot/util-crypto';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import { buildFeeWalletLink } from '../src/AccountSecurity.ts';
import { TxSigner } from '../src/TxSigner.ts';
import type { ArgonClient } from '../src/MainchainClients.ts';
import type { PreviousRuntimeSpec } from '../src/runtimeCompatibility.ts';

describe('fee-wallet consent', () => {
  it.for([
    { spec: 164, otherSubmitter: false },
    { spec: 164, otherSubmitter: true },
    { spec: 165, otherSubmitter: false },
    { spec: 165, otherSubmitter: true },
  ])(
    'binds fee-wallet and required main consent to the exact call (runtime $spec, other submitter: $otherSubmitter)',
    async ({ spec, otherSubmitter }) => {
      await cryptoWaitReady();
      let registry = getOfflineRegistry();
      if (spec === 164) {
        registry = new TypeRegistry();
        const source = await readRuntimeSource('1.8.2');
        registry.setMetadata(new Metadata(registry, JSON.parse(source.metadataSource!).result));
      }
      const metadata = registry.metadata;
      const calls = decorateExtrinsics(registry, metadata, 15);
      const method = spec === 164 ? 'linkFeeWallets' : 'linkAccounts';
      const link = calls.accountSecurity[method];
      const keyring = new Keyring({ type: 'sr25519' });
      const account = new TxSigner(keyring.addFromUri('//Alice'));
      const feeWallets = ['//Alice//delegate', '//Alice//proxy'].map(uri => new TxSigner(keyring.addFromUri(uri)));
      const client = runtimeClient({
        registry,
        tx: {
          accountSecurity: {
            [method]: (...args: Parameters<typeof link>) => registry.createType('Extrinsic', link(...args)),
          },
        },
        genesisHash: registry.createType('Hash', new Uint8Array(32).fill(69)),
        runtimeVersion: registry.createType('RuntimeVersion', { specVersion: spec, transactionVersion: 1 }),
        query: {
          accountSecurity: {
            managedWalletOwnerByAccount: async () => null,
            nextNonce: async () => 7n,
            registrations: { multi: async (groups: readonly string[]) => groups.map(() => null) },
          },
        },
      }) as unknown as ArgonClient;

      const submitter = otherSubmitter ? keyring.addFromUri('//Bob').address : account.address;
      const tx = await buildFeeWalletLink({ client, account, submitter, feeWallets, expiresAt: 100 });
      expect(tx.method.section).toBe('accountSecurity');
      expect(tx.method.method).toBe(method);
      expect(tx.method.args[2].toJSON()).toMatchObject({ group: account.address, nonce: 7, expiresAt: 100 });
      const authorization = registry.createType<
        PalletAccountSecurityAuthorization | PreviousRuntimeSpec.PalletAccountSecurityAuthorization
      >('PalletAccountSecurityAuthorization', tx.method.args[2].toU8a());
      const approvals = registry
        .createType('Vec<PalletAccountSecurityApproval>', tx.method.args[3])
        .map(approval =>
          registry.createType<PalletAccountSecurityApproval | PreviousRuntimeSpec.PalletAccountSecurityApproval>(
            'PalletAccountSecurityApproval',
            approval.toU8a(),
          ),
        );
      const signers = [...feeWallets];
      if (otherSubmitter) signers.push(account);
      expect(approvals).toHaveLength(signers.length);

      const changed = registry.createType(
        'Extrinsic',
        link(account.address, [feeWallets[0].address], authorization, []),
      );
      for (const [index, approval] of approvals.entries()) {
        const wallet = signers[index];
        expect(approval.signer.toString()).toBe(wallet.address);
        for (const [call, expected] of [
          [tx.method, true],
          [changed.method, false],
        ] as const) {
          const canonical = link(...call.args.slice(0, -1), []);
          // The runtime signs the canonical call in its nonce-zero, immortal approval context.
          const encoded = registry
            .createType(
              'ExtrinsicPayload',
              {
                method: canonical.toHex(),
                specVersion: spec,
                transactionVersion: 1,
                genesisHash: client.genesisHash,
                blockHash: client.genesisHash,
                era: '0x00',
                nonce: 0,
                tip: 0,
                mode: 0,
              },
              { version: 4 },
            )
            .toU8a({ method: true });
          const signingBytes = encoded.length > 256 ? blake2AsU8a(encoded) : encoded;
          expect(signatureVerify(signingBytes, approval.signature.toU8a(), wallet.publicKey).isValid).toBe(expected);
        }
      }
    },
  );
});
