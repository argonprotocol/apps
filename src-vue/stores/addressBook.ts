import { reactive } from 'vue';
import { AddressBook } from '../lib/AddressBook.ts';
import { getDbPromise } from './helpers/dbPromise.ts';
import { getWalletKeys } from './wallets.ts';
import { getMainchainClient } from './mainchain.ts';
import { useCertificationController } from './certificationController.ts';

let addressBook: AddressBook | undefined;

export function getAddressBook(): AddressBook {
  if (!addressBook) {
    addressBook = new AddressBook(
      getDbPromise(),
      getWalletKeys(),
      () => getMainchainClient(false),
      () => useCertificationController().operationalInvites,
    );
    addressBook.data = reactive(addressBook.data);
  }
  if (!addressBook.data.isLoaded) void addressBook.load().catch(() => undefined);
  return addressBook;
}
