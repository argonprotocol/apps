import { createAccountSecuritySigningPayload, type SubmittableExtrinsic } from '@argonprotocol/mainchain';
import type { Call } from '@polkadot/types/interfaces';
import type { PalletAccountSecurityApproval, PalletAccountSecurityAuthorization } from '@polkadot/types/lookup';
import { blake2AsU8a } from '@polkadot/util-crypto';
import type { ArgonClient } from './MainchainClients.js';
import { resolveAccountCommitmentDefaultAccount } from './AccountCommitments.js';
import type { TxSigner } from './TxSigner.js';
import type { PreviousRuntimeSpec } from './runtimeCompatibility.js';

/** Association can precede role setup only when the runtime exposes the independent call. */
export function supportsIndependentWalletAssociation(client: Pick<ArgonClient, 'tx'>): boolean {
  const calls = client.tx?.accountSecurity as
    | ArgonClient['tx']['accountSecurity']
    | PreviousRuntimeSpec.Transactions<'promise'>['accountSecurity']
    | undefined;
  return calls !== undefined && 'linkAccounts' in calls && typeof calls.linkAccounts === 'function';
}

/** Native detached consent for the exact wallet list and current authorization nonce. */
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
  const calls = client.tx.accountSecurity as
    | ArgonClient['tx']['accountSecurity']
    | PreviousRuntimeSpec.Transactions<'promise'>['accountSecurity'];
  let link:
    | ArgonClient['tx']['accountSecurity']['linkAccounts']
    | PreviousRuntimeSpec.Transactions<'promise'>['accountSecurity']['linkFeeWallets'];
  if ('linkAccounts' in calls && typeof calls.linkAccounts === 'function') {
    link = calls.linkAccounts;
  } else if ('linkFeeWallets' in calls && typeof calls.linkFeeWallets === 'function') {
    link = calls.linkFeeWallets;
  } else {
    throw new Error('Wallet association is unavailable on this network. Check that you are using a supported network.');
  }

  const groups = await Promise.all(
    [account, ...feeWallets].map(wallet => resolveAccountCommitmentDefaultAccount(client, wallet.address)),
  );
  if (groups.some(group => group === null))
    throw new Error('Wallet financial membership is unavailable. Retry association.');
  const [nonce, registrations] = await Promise.all([
    client.query.accountSecurity.nextNonce(account.address),
    client.query.accountSecurity.registrations.multi([
      ...new Set(groups.filter((group): group is string => group !== null)),
    ]),
  ]);
  if (registrations === null) throw new Error('Wallet security policies are unavailable. Retry association.');
  if (registrations.some(Boolean))
    throw new Error(
      'Wallet association requires the existing on-chain security approvals. Use a compatible approval client.',
    );

  const authorization = client.registry.createType<
    PalletAccountSecurityAuthorization | PreviousRuntimeSpec.PalletAccountSecurityAuthorization
  >('PalletAccountSecurityAuthorization', {
    group: account.address,
    nonce,
    expiresAt,
    policyHash: client.registry.createType('Option<PalletAccountSecurityPolicy>', null).hash.toHex(),
  });
  const addresses = feeWallets.map(wallet => wallet.address);
  const unsigned = link(account.address, addresses, authorization, []);
  const call = client.registry.createType('Call', unsigned.method);
  const signers = new Map(feeWallets.map(wallet => [wallet.address, wallet]));
  if (submitter !== account.address) signers.set(account.address, account);

  const approvals = [...signers.values()].map(wallet => createAccountSecurityApproval(client, wallet, call));
  return link(account.address, addresses, authorization, approvals);
}

/** Sign canonical native consent using the connected runtime registry. */
export function createAccountSecurityApproval(client: ArgonClient, wallet: TxSigner, call: Call) {
  let payload: ReturnType<typeof createAccountSecuritySigningPayload>;
  if (call.section === 'accountSecurity' && call.method === 'linkFeeWallets') {
    // Runtime 164 retains this call, which the runtime 165 SDK no longer accepts.
    const method = client.registry.findMetaCall(call.callIndex);
    payload = client.registry
      .createType('SignerPayload', {
        address: wallet.address,
        method: method(...call.args.slice(0, -1), []),
        runtimeVersion: client.runtimeVersion,
        genesisHash: client.genesisHash,
        blockHash: client.genesisHash,
        blockNumber: 0,
        era: '0x00',
        nonce: 0,
        tip: 0,
        mode: 0,
        signedExtensions: client.registry.signedExtensions,
        version: 4,
      })
      .toPayload();
  } else {
    payload = createAccountSecuritySigningPayload(client.raw, wallet.address, call);
  }

  const encoded = client.registry.createType('ExtrinsicPayload', payload, { version: 4 }).toU8a({ method: true });
  const signingBytes = encoded.length > 256 ? blake2AsU8a(encoded) : encoded;
  return client.registry.createType<PalletAccountSecurityApproval | PreviousRuntimeSpec.PalletAccountSecurityApproval>(
    'PalletAccountSecurityApproval',
    {
      signer: wallet.address,
      signature: wallet.sign(signingBytes, { withType: true }),
      withMetadataHash: false,
    },
  );
}
