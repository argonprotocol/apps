import type { QueryableModuleConsts } from '@polkadot/api-base/types';
import type { u8 } from '@polkadot/types-codec';
import { u8aToHex, type SubmittableExtrinsic } from '@argonprotocol/mainchain';
import { stringToU8a } from '@polkadot/util';
import { blake2AsU8a } from '@polkadot/util-crypto';
import type { ArgonClient } from './MainchainClients.js';
import type { IOperationalAccessProof } from './OperationalAccessProof.js';
import type { TxSigner } from './TxSigner.js';
import { createAccountSecurityApproval } from './AccountSecurity.js';
import { resolveAccountCommitmentDefaultAccount } from './AccountCommitments.js';

/** Build a registration authorized by the operational key; the caller chooses its submitter. */
export async function buildOperationalRegistration(args: {
  client: ArgonClient;
  operationalAccount: TxSigner;
  vaultAccount: TxSigner;
  miningAccount: TxSigner;
  encryptionPubkey: Uint8Array;
  accessProof: IOperationalAccessProof | null;
  linkedAccounts?: readonly TxSigner[];
}): Promise<SubmittableExtrinsic> {
  const {
    client,
    operationalAccount,
    vaultAccount,
    miningAccount,
    encryptionPubkey,
    accessProof,
    linkedAccounts = [],
  } = args;
  const constants: QueryableModuleConsts = client.raw.consts.operationalAccounts;
  const proofVersion = (constants.registrationProofVersion as u8 | undefined)?.toNumber();
  if (proofVersion === 3) {
    const signers = [
      ...new Map(
        [operationalAccount, vaultAccount, miningAccount, ...linkedAccounts].map(wallet => [wallet.address, wallet]),
      ).values(),
    ];
    const groups = await Promise.all(
      signers.map(wallet => resolveAccountCommitmentDefaultAccount(client, wallet.address)),
    );
    if (groups.some(group => group === null))
      throw new Error('Wallet financial membership is unavailable. Retry registration.');
    const distinctGroups = [...new Set(groups.filter((group): group is string => group !== null))];
    const protections = await client.query.accountSecurity.registrations.multi(distinctGroups);
    if (protections === null) throw new Error('Wallet security policies are unavailable. Retry registration.');
    if (protections.some(Boolean))
      throw new Error(
        'Operator registration requires the existing on-chain security approvals for these wallets. Use a compatible approval client.',
      );

    const group = groups[signers.findIndex(wallet => wallet.address === vaultAccount.address)]!;
    const [nonce, header] = await Promise.all([
      client.query.accountSecurity.nextNonce(group),
      client.rpc.chain.getHeader(),
    ]);
    const consent = {
      linkedAccounts: linkedAccounts.map(wallet => wallet.address),
      authorization: {
        group,
        nonce,
        expiresAt: header.number.toNumber() + 64,
        policyHash: client.registry.createType('Option<PalletAccountSecurityPolicy>', null).hash.toHex(),
      },
      approvals: [],
    };
    const registration = {
      operationalAccount: operationalAccount.address,
      vaultAccount: vaultAccount.address,
      miningAccount: miningAccount.address,
      encryptionPubkey,
      accessProof,
      consent,
    };
    const unsigned = client.tx.operationalAccounts.register({ V2: registration });
    const call = client.registry.createType('Call', unsigned.method);
    const approvals = signers.map(wallet => createAccountSecurityApproval(client, wallet, call));
    return client.tx.operationalAccounts.register({ V2: { ...registration, consent: { ...consent, approvals } } });
  }
  if (proofVersion !== undefined && proofVersion !== 2) {
    throw new Error('Unsupported operational registration proof version. Update the app before registering.');
  }

  let payload: Uint8Array;
  if (proofVersion === 2) {
    // Proof signatures are excluded, including the upstream invite signature.
    payload = client.registry
      .createType('(Bytes,H256,AccountId,AccountId,AccountId,[u8;32],Option<AccountId>)', [
        u8aToHex(stringToU8a('argon/operational-registration/v2')),
        client.genesisHash,
        operationalAccount.address,
        vaultAccount.address,
        miningAccount.address,
        encryptionPubkey,
        accessProof?.upstreamAccount,
      ])
      .toU8a();
  } else {
    payload = client.registry
      .createType('(Bytes,AccountId,AccountId)', [
        u8aToHex(stringToU8a('operational_primary_account')),
        operationalAccount.address,
        operationalAccount.address,
      ])
      .toU8a();
  }
  const operationalSignature = operationalAccount.sign(blake2AsU8a(payload, 256), { withType: true });

  const roleProof = (account: TxSigner, domain: string) => {
    const rolePayload = client.registry
      .createType('(Bytes,AccountId,AccountId)', [
        u8aToHex(stringToU8a(domain)),
        operationalAccount.address,
        account.address,
      ])
      .toU8a();
    return { signature: account.sign(blake2AsU8a(rolePayload, 256), { withType: true }) };
  };

  const registration = client.registry.createType('PalletOperationalAccountsRegistration', {
    V1: {
      operationalAccount: operationalAccount.address,
      vaultAccount: vaultAccount.address,
      miningAccount: miningAccount.address,
      encryptionPubkey,
      operationalAccountProof: { signature: operationalSignature },
      vaultAccountProof: roleProof(vaultAccount, 'operational_vault_account'),
      miningAccountProof: roleProof(miningAccount, 'operational_mining_account'),
      accessProof,
    },
  });
  return client.tx.operationalAccounts.register(registration.toU8a());
}
