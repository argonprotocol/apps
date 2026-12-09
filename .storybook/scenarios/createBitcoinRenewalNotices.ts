import { BitcoinLock, type IBitcoinLockConfig } from '@argonprotocol/apps-core';
import { fn } from 'storybook/test';
import type BitcoinLocks from '../../src-vue/lib/BitcoinLocks.ts';
import { getBitcoinLockExpiryNotices, type IBitcoinLockExpiryNotice } from '../../src-vue/lib/Alerts.ts';
import { BITCOIN_BLOCK_MILLIS } from '../../src-vue/lib/Env.ts';
import type { IBitcoinLockRecord } from '../../src-vue/interfaces/IBitcoinLockRecord.ts';

export function setPendingBitcoinRenewal(bitcoinLocks: BitcoinLocks, lock: IBitcoinLockRecord, accepted = false): void {
  const current = new BitcoinLock({
    ...lock,
    ...lock.scriptDetails!,
    lockId: lock.lockId!,
    ownerAccount: lock.ownerAccount ?? '5SyntheticRenewalOwner',
    microgonsAtTargetPerBtc: lock.microgonsAtTargetPerBtc ?? 68_000_000_000n,
    securitizationCoverageMicrogons: lock.securitizationCoverageMicrogons ?? 0n,
    securitizationTick: lock.securitizationTick ?? 10_000,
    fissionedSatoshis: lock.fissionedSatoshis ?? 0n,
    fundingUtxos: [{ utxoRef: { txid: `0x${'34'.repeat(32)}`, vout: 0 }, satoshis: lock.fundedSatoshis }],
    securitizationHoldExpirationBitcoinHeight: lock.securitizationHoldExpirationBitcoinHeight ?? 0,
    isFlexible: lock.isFlexible ?? false,
    createdAtArgonBlock: lock.createdAtArgonBlock ?? 1,
  });
  const successor = new BitcoinLock({
    ...current,
    lockId: current.lockId + 100_000,
    fundedSatoshis: 0n,
    fundingUtxos: [],
  });
  const request = {
    successorLockId: successor.lockId,
    bitcoinNetworkFee: 2_000n,
    redemptionAmount: 0n,
    expectedTransactionId: `0x${'12'.repeat(32)}`,
    ownerSignatures: [],
    expiresAtBitcoinHeight: 1_001_000,
  };
  bitcoinLocks.data.pendingRollovers = [{ lock: current, successor, request, acceptance: null, settlement: null }];
  if (accepted) {
    bitcoinLocks.data.pendingRollovers[0].acceptance = {
      request,
      acceptedAtBlockNumber: 1_000,
      repaidBitcoinNetworkFee: request.bitcoinNetworkFee,
    };
  }
}

/** Supply synthetic chain terms, then let the production selector choose the notices. */
export function createBitcoinRenewalNotices(
  bitcoinLocks: BitcoinLocks,
  renewals: readonly IBitcoinLockExpiryNotice[],
): IBitcoinLockExpiryNotice[] {
  const now = Date.now();
  const dayMillis = 24 * 60 * 60 * 1_000;
  const oracleBitcoinBlockHeight = 1_000_000;
  bitcoinLocks.data.oracleBitcoinBlockHeight = oracleBitcoinBlockHeight;
  bitcoinLocks.data.financialRevision = 1;
  Object.defineProperty(bitcoinLocks, 'config', {
    configurable: true,
    value: { lockReleaseCosignDeadlineFrames: 10, ticksPerFrame: 1_440, ticksPerBitcoinBlock: 10n } satisfies Pick<
      IBitcoinLockConfig,
      'lockReleaseCosignDeadlineFrames' | 'ticksPerFrame' | 'ticksPerBitcoinBlock'
    >,
  });

  for (const lock of bitcoinLocks.getAllLocks()) {
    if (lock.scriptDetails) {
      lock.scriptDetails.vaultClaimHeight =
        oracleBitcoinBlockHeight + Math.ceil((60 * dayMillis) / BITCOIN_BLOCK_MILLIS);
    }
  }
  for (const { lock, actionDueAt } of renewals) {
    lock.scriptDetails!.vaultClaimHeight =
      oracleBitcoinBlockHeight + Math.ceil((actionDueAt + 10 * dayMillis - now) / BITCOIN_BLOCK_MILLIS);
  }
  bitcoinLocks.unlockDeadlineTime = fn(lock => {
    return (
      now + (lock.scriptDetails!.vaultClaimHeight - oracleBitcoinBlockHeight) * BITCOIN_BLOCK_MILLIS - 10 * dayMillis
    );
  });
  return getBitcoinLockExpiryNotices(bitcoinLocks);
}
