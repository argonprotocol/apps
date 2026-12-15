import { watch } from 'vue';
import type { TransactionOperations } from '../lib/txs/index.ts';
import { getArgonBonds, getBondTransactionOperations } from './argonBonds.ts';
import { getBitcoinFissions, getBitcoinLocks, getBitcoinTransactionOperations } from './bitcoin.ts';
import { getStabilizerBuyOperations, getStabilizerBuys } from './stabilizerBuys.ts';
import { SetAccountCommitment } from '../lib/txs/AccountCommitment.set.ts';
import { RequestWithdrawableFunds } from '../lib/txs/AccountCommitment.requestWithdrawable.ts';
import { CommitWithdrawableFunds } from '../lib/txs/AccountCommitment.commitWithdrawable.ts';
import { AccountCommitmentCollect } from '../lib/txs/AccountCommitment.collect.ts';
import { LinkFeeWallets } from '../lib/txs/AccountSecurity.linkFeeWallets.ts';
import { getTransactionTracker } from './transactions.ts';
import { getWalletKeys, getWalletsForArgon } from './wallets.ts';
import { getMyVault } from './vaults.ts';

let restorationStarted = false;
let setAccountCommitment: SetAccountCommitment | undefined;
let requestWithdrawableFunds: RequestWithdrawableFunds | undefined;
let commitWithdrawableFunds: CommitWithdrawableFunds | undefined;
let accountCommitmentCollect: AccountCommitmentCollect | undefined;
let linkFeeWallets: LinkFeeWallets | undefined;

export function getLinkFeeWallets(): LinkFeeWallets {
  linkFeeWallets ??= new LinkFeeWallets(getWalletKeys(), getTransactionTracker());
  return linkFeeWallets;
}

export function getSetAccountCommitment(): SetAccountCommitment {
  setAccountCommitment ??= new SetAccountCommitment(getWalletKeys(), getTransactionTracker(), getWalletsForArgon());
  return setAccountCommitment;
}

export function getRequestWithdrawableFunds(): RequestWithdrawableFunds {
  requestWithdrawableFunds ??= new RequestWithdrawableFunds(getTransactionTracker());
  return requestWithdrawableFunds;
}

export function getCommitWithdrawableFunds(): CommitWithdrawableFunds {
  commitWithdrawableFunds ??= new CommitWithdrawableFunds(getTransactionTracker());
  return commitWithdrawableFunds;
}

export function getAccountCommitmentCollect(): AccountCommitmentCollect {
  accountCommitmentCollect ??= new AccountCommitmentCollect(
    getMyVault(),
    getWalletsForArgon(),
    getSetAccountCommitment(),
    getTransactionTracker(),
  );
  return accountCommitmentCollect;
}

export function restoreTransactions(): void {
  if (restorationStarted) return;
  restorationStarted = true;

  const bitcoinOperations = getBitcoinTransactionOperations();
  const bondOperations = getBondTransactionOperations();
  const bitcoinLocks = getBitcoinLocks();
  const bitcoinFissions = getBitcoinFissions();
  const bonds = getArgonBonds();
  const stabilizerBuys = getStabilizerBuys();
  const stabilizerBuyOperations = getStabilizerBuyOperations();
  let bitcoinLoad: Promise<unknown> | undefined;
  let bondLoad: Promise<unknown> | undefined;
  let stabilizerBuyLoad: Promise<unknown> | undefined;

  const restore = async (
    operations: Array<Pick<TransactionOperations[keyof TransactionOperations], 'load'>>,
    name: string,
  ) => {
    const pending = new Set(operations);
    let retryDelayMs = 1_000;
    while (pending.size) {
      const batch = [...pending];
      const results = await Promise.allSettled(batch.map(operation => operation.load()));
      for (const [index, result] of results.entries()) {
        if (result.status === 'fulfilled') {
          pending.delete(batch[index]);
        } else {
          console.warn(`[Transactions] Retrying pending ${name} operations`, result.reason);
        }
      }
      if (!pending.size) return;
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
    }
  };

  void restore(
    [
      getSetAccountCommitment(),
      getRequestWithdrawableFunds(),
      getCommitWithdrawableFunds(),
      getAccountCommitmentCollect(),
      getLinkFeeWallets(),
    ],
    'account commitment',
  );

  watch(
    () =>
      [
        bitcoinLocks.data.readiness,
        bitcoinFissions.data.readiness,
        bonds.data.isLoaded,
        stabilizerBuys.data.isLoaded,
      ] as const,
    ([lockReadiness, fissionReadiness, bondsLoaded, stabilizerBuysLoaded]) => {
      if (lockReadiness === 'ready' && fissionReadiness === 'ready' && !bitcoinLoad) {
        bitcoinLoad = restore(Object.values(bitcoinOperations), 'Bitcoin');
      }
      if (bondsLoaded && !bondLoad) {
        bondLoad = restore(Object.values(bondOperations), 'bond and stake');
      }
      if (stabilizerBuysLoaded && !stabilizerBuyLoad) {
        stabilizerBuyLoad = restore(Object.values(stabilizerBuyOperations), 'Stabilizer Buy');
      }
    },
    { immediate: true },
  );
}
