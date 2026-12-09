import type { BitcoinLiquidClose } from './BitcoinLiquid.close.ts';
import type { BitcoinLiquidCreate } from './BitcoinLiquid.create.ts';
import type { BitcoinLiquidRatchet } from './BitcoinLiquid.ratchet.ts';
import type { BitcoinOrphanRelease } from './BitcoinOrphan.release.ts';
import type { BitcoinLockCreate } from './BitcoinLock.create.ts';
import type { BitcoinLockRelease } from './BitcoinLock.release.ts';
import type { BitcoinLockRenew } from './BitcoinLock.renew.ts';
import type { BitcoinLockResecuritize } from './BitcoinLock.resecuritize.ts';

export interface TransactionOperations {
  bitcoinLiquidClose: BitcoinLiquidClose;
  bitcoinLiquidCreate: BitcoinLiquidCreate;
  bitcoinLiquidRatchet: BitcoinLiquidRatchet;
  bitcoinOrphanRelease: BitcoinOrphanRelease;
  bitcoinLockCreate: BitcoinLockCreate;
  bitcoinLockRelease: BitcoinLockRelease;
  bitcoinLockRenew: BitcoinLockRenew;
  bitcoinLockResecuritize: BitcoinLockResecuritize;
}
