import { describe, expect, it } from 'vitest';
import { createAccountSecuritySigningPayload, getOfflineRegistry, Keyring } from '@argonprotocol/mainchain';
import { decorateExtrinsics } from '@polkadot/types/metadata/decorate';
import type { PalletAccountSecurityApproval, PalletAccountSecurityAuthorization } from '@polkadot/types/lookup';
import { blake2AsU8a, cryptoWaitReady, signatureVerify } from '@polkadot/util-crypto';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { buildFeeWalletLink } from '../src/AccountSecurity.ts';
import { TxSigner } from '../src/TxSigner.ts';
import type { ArgonClient } from '../src/MainchainClients.ts';

describe('fee-wallet consent', () => {
  it.for([false, true])(
    'binds fee-wallet and required main consent to the exact call (other submitter: %s)',
    async otherSubmitter => {
      await cryptoWaitReady();
      const registry = getOfflineRegistry();
      const metadata = registry.metadata;
      const calls = decorateExtrinsics(registry, metadata, 15);
      const keyring = new Keyring({ type: 'sr25519' });
      const account = new TxSigner(keyring.addFromUri('//Alice'));
      const feeWallets = ['//Alice//delegate', '//Alice//proxy'].map(uri => new TxSigner(keyring.addFromUri(uri)));
      const client = runtimeClient({
        registry,
        tx: {
          accountSecurity: {
            linkFeeWallets: (...args: Parameters<typeof calls.accountSecurity.linkFeeWallets>) =>
              registry.createType('Extrinsic', calls.accountSecurity.linkFeeWallets(...args)),
          },
        },
        genesisHash: registry.createType('Hash', new Uint8Array(32).fill(69)),
        runtimeVersion: registry.createType('RuntimeVersion', { specVersion: 163, transactionVersion: 1 }),
        query: { accountSecurity: { nextNonce: async () => 7n, registrations: async () => null } },
      }) as unknown as ArgonClient;

      const submitter = otherSubmitter ? keyring.addFromUri('//Bob').address : account.address;
      const tx = await buildFeeWalletLink({ client, account, submitter, feeWallets, expiresAt: 100 });
      expect(tx.method.section).toBe('accountSecurity');
      expect(tx.method.method).toBe('linkFeeWallets');
      expect(tx.method.args[2].toJSON()).toMatchObject({ group: account.address, nonce: 7, expiresAt: 100 });
      const authorization = registry.createType<PalletAccountSecurityAuthorization>(
        'PalletAccountSecurityAuthorization',
        tx.method.args[2].toU8a(),
      );
      const approvals = registry
        .createType('Vec<PalletAccountSecurityApproval>', tx.method.args[3])
        .map(approval =>
          registry.createType<PalletAccountSecurityApproval>('PalletAccountSecurityApproval', approval.toU8a()),
        );
      const signers = [...feeWallets];
      if (otherSubmitter) signers.push(account);
      expect(approvals).toHaveLength(signers.length);

      const changed = client.tx.accountSecurity.linkFeeWallets(
        account.address,
        [feeWallets[0].address],
        authorization,
        [],
      );
      for (const [index, approval] of approvals.entries()) {
        const wallet = signers[index];
        expect(approval.signer.toString()).toBe(wallet.address);
        for (const [call, expected] of [
          [tx.method, true],
          [changed.method, false],
        ] as const) {
          const payload = createAccountSecuritySigningPayload(
            client.raw,
            wallet.address,
            registry.createType('Call', call),
          );
          const encoded = registry.createType('ExtrinsicPayload', payload, { version: 4 }).toU8a({ method: true });
          const signingBytes = encoded.length > 256 ? blake2AsU8a(encoded) : encoded;
          expect(signatureVerify(signingBytes, approval.signature.toU8a(), wallet.publicKey).isValid).toBe(expected);
        }
      }
    },
  );
});
