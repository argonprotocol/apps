import { createAccountSecuritySigningPayload, type SubmittableExtrinsic } from '@argonprotocol/mainchain';
import { blake2AsU8a } from '@polkadot/util-crypto';
import type { ArgonClient } from './MainchainClients.js';
import type { TxSigner } from './TxSigner.js';

/** Native detached consent for the exact fee-wallet list and current authorization nonce. */
export async function buildFeeWalletLink({
  client,
  account,
  submitter = account.address,
  feeWallets,
  expiresAt,
}: {
  client: ArgonClient;
  account: TxSigner;
  submitter?: string;
  feeWallets: readonly TxSigner[];
  expiresAt: number;
}): Promise<SubmittableExtrinsic> {
  const [nonce, registration] = await Promise.all([
    client.query.accountSecurity.nextNonce(account.address),
    client.query.accountSecurity.registrations(account.address),
  ]);
  if (registration) throw new Error('Fee-wallet registration requires this account’s existing security approvals.');

  const authorization = {
    group: account.address,
    nonce,
    expiresAt,
    policyHash: client.registry.createType('Option<PalletAccountSecurityPolicy>', null).hash.toHex(),
  };
  const addresses = feeWallets.map(wallet => wallet.address);
  const unsigned = client.tx.accountSecurity.linkFeeWallets(account.address, addresses, authorization, []);
  const call = client.registry.createType('Call', unsigned.method);
  const signers = [...feeWallets];
  if (submitter !== account.address) signers.push(account);

  const approvals = signers.map(wallet => {
    const payload = createAccountSecuritySigningPayload(client.raw, wallet.address, call);
    const encoded = client.registry.createType('ExtrinsicPayload', payload, { version: 4 }).toU8a({ method: true });
    const signingBytes = encoded.length > 256 ? blake2AsU8a(encoded) : encoded;
    return {
      signer: wallet.address,
      signature: client.registry.createType(
        'ArgonPrimitivesAccountSecurityApprovalSignature',
        wallet.sign(signingBytes, { withType: true }),
      ),
      withMetadataHash: false,
    };
  });
  return client.tx.accountSecurity.linkFeeWallets(account.address, addresses, authorization, approvals);
}
