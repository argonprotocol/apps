import { Keyring, mnemonicGenerate, getOfflineRegistry } from '@argonprotocol/mainchain';
import { bip39 } from '@argonprotocol/bitcoin';
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english';
import { WalletKeys } from '../../lib/WalletKeys.ts';

const DEFAULT_TEST_MNEMONIC = 'test test test test test test test test test test test junk';

export function createTestCall(
  registry: ReturnType<typeof getOfflineRegistry>,
  palletName: string,
  method: string,
  args: Record<string, unknown>,
) {
  const pallet = registry.metadata.pallets.find(pallet => pallet.name.eq(palletName))!;
  const variant = registry.lookup
    .getSiType(pallet.calls.unwrap().type)
    .def.asVariant.variants.find(variant => variant.name.eq(method))!;
  return registry.createType('Call', {
    callIndex: Uint8Array.of(pallet.index.toNumber(), variant.index.toNumber()),
    args,
  });
}

function resolveTestSecrets(mnemonicOrUri?: string) {
  const substrateSuri = mnemonicOrUri ?? DEFAULT_TEST_MNEMONIC;
  const masterMnemonic = bip39.validateMnemonic(substrateSuri, englishWordlist) ? substrateSuri : DEFAULT_TEST_MNEMONIC;

  return { substrateSuri, masterMnemonic };
}

export function createTestWallet(
  mnemonic?: string,
  capabilities: { canSign?: boolean; canAccessServer?: boolean } = {},
) {
  const { substrateSuri, masterMnemonic } = resolveTestSecrets(mnemonic ?? mnemonicGenerate());
  const keypair = new Keyring({ type: 'sr25519' }).addFromUri(substrateSuri);
  const legacyMiningHoldAccount = keypair.derive('//holding');
  const miningBotAccount = keypair.derive('//mining');
  const vaultingAccount = keypair.derive('//vaulting');
  const operationalAccount = keypair.derive('//operational');

  return {
    mnemonic: masterMnemonic,
    legacyMiningHoldAccount,
    miningBotAccount,
    vaultingAccount,
    operationalAccount,
    walletKeys: WalletKeys.fromMnemonic(masterMnemonic, {
      substrateSuri,

      ...capabilities,
    }),
  };
}

export function createMockWalletKeys(
  mnemonic?: string,
  capabilities: { canSign?: boolean; canAccessServer?: boolean } = {},
) {
  return createTestWallet(mnemonic, capabilities).walletKeys;
}
