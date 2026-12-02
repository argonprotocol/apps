import { describe, expect, it, vi } from 'vitest';
import { computed, reactive } from 'vue';
import type { IWalletRecord } from '../lib/db/WalletsTable.ts';
import { WalletForBitcoin } from '../lib/WalletForBitcoin.ts';
import { WalletForEthereum } from '../lib/WalletForEthereum.ts';
import { BitcoinLockStatus } from '../interfaces/IBitcoinLockRecord.ts';
import {
  BitcoinReleaseKind,
  BitcoinReleaseStatus,
  type IBitcoinReleaseRecord,
} from '../interfaces/IBitcoinReleaseRecord.ts';
import {
  BitcoinUtxoSpendStatus,
  BitcoinUtxoStatus,
  type IBitcoinUtxoRecord,
} from '../interfaces/IBitcoinUtxoRecord.ts';
import { createLock, createStore } from './helpers/bitcoin.ts';
import {
  closeWalletView,
  getBitcoinDepositAttention,
  getInitialAddWalletOverlayState,
  getInitialWalletOverlayState,
  getUnattachedBitcoinView,
  showAddWalletInOverlay,
  showWalletView,
  WALLET_MOVE_LABEL,
} from '../wallets/walletOverlayState.ts';

const defaultArgonRecord = {
  id: 1,
  walletType: 'argon',
  name: 'Internal App Wallet',
  address: 'argon-address',
  sortOrder: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
} satisfies IWalletRecord;

const ethereumA = {
  ...defaultArgonRecord,
  id: 2,
  walletType: 'ethereum',
  name: 'Default Ethereum',
  address: '0x0000000000000000000000000000000000000001',
} satisfies IWalletRecord;

const ethereumB = {
  ...ethereumA,
  id: 3,
  name: 'External Ethereum',
  address: '0x0000000000000000000000000000000000000002',
} satisfies IWalletRecord;
const ethereumWalletA = new WalletForEthereum(ethereumA.address, undefined, ethereumA, true);
const ethereumWalletB = new WalletForEthereum(ethereumB.address, undefined, ethereumB);
const bitcoinWallet = new WalletForBitcoin(
  () => ({}) as never,
  () => '5BitcoinLockOwner',
  {} as never,
);

describe('wallet overlay state', () => {
  it('opens the default Argon main view without selecting another wallet', () => {
    expect(getInitialWalletOverlayState()).toEqual({
      centerView: { type: 'main' },
      activeConnector: undefined,
      showBack: false,
    });
  });

  it('opens the main view with a requested Ethereum connector', () => {
    expect(getInitialWalletOverlayState(ethereumWalletA)).toEqual({
      centerView: { type: 'main' },
      activeConnector: ethereumWalletA,
      showBack: false,
    });
  });

  it.each(['send', 'receive', 'privateKey'] as const)('does not show Back when opening the %s panel directly', view => {
    expect(getInitialWalletOverlayState(ethereumWalletA, view)).toEqual({
      centerView: { type: view },
      activeConnector: ethereumWalletA,
      showBack: false,
    });
  });

  it('returns a directly opened Add Ethereum view to the main panel', () => {
    const state = getInitialAddWalletOverlayState('choice');
    expect(state).toEqual({
      centerView: { type: 'addEthereum', initialStep: 'choice' },
      showBack: false,
    });
    expect(closeWalletView(state)).toEqual({
      centerView: { type: 'main' },
      activeConnector: undefined,
      showBack: false,
    });
  });

  it('returns an in-overlay Add Ethereum view to the main panel', () => {
    const state = getInitialWalletOverlayState(bitcoinWallet);

    expect(showAddWalletInOverlay(state, 'external')).toEqual({
      centerView: { type: 'addEthereum', initialStep: 'external' },
      activeConnector: undefined,
      showBack: false,
    });
    expect(closeWalletView(showAddWalletInOverlay(state, 'external'))).toEqual({
      centerView: { type: 'main' },
      activeConnector: undefined,
      showBack: false,
    });
  });

  it('closes the overlay from the main panel', () => {
    expect(closeWalletView(getInitialWalletOverlayState())).toBeUndefined();
  });

  it.each(['send', 'receive', 'privateKey'] as const)(
    'returns the %s panel to main while preserving the active connector',
    view => {
      const state = showWalletView(getInitialWalletOverlayState(bitcoinWallet), view, bitcoinWallet);

      expect(closeWalletView(state)).toEqual({
        centerView: { type: 'main' },
        activeConnector: bitcoinWallet,
        showBack: false,
      });
    },
  );

  it('returns to main and targets the newly added Ethereum connector', () => {
    const addState = showAddWalletInOverlay(getInitialWalletOverlayState(), 'external');

    expect(showWalletView(addState, 'main', ethereumWalletB)).toEqual({
      centerView: { type: 'main' },
      activeConnector: ethereumWalletB,
      showBack: false,
    });
  });

  it('navigates between wallet views while preserving the active connector', () => {
    const state = getInitialWalletOverlayState(bitcoinWallet);

    const sendState = showWalletView(state, 'send', state.activeConnector);
    expect(sendState).toEqual({
      centerView: { type: 'send' },
      activeConnector: bitcoinWallet,
      showBack: true,
    });
    expect(showWalletView(sendState, 'receive', sendState.activeConnector)).toEqual({
      centerView: { type: 'receive' },
      activeConnector: bitcoinWallet,
      showBack: true,
    });
    expect(showWalletView(sendState, 'privateKey', sendState.activeConnector)).toEqual({
      centerView: { type: 'privateKey' },
      activeConnector: bitcoinWallet,
      showBack: true,
    });
    expect(showWalletView(sendState, 'main', sendState.activeConnector)).toEqual({
      centerView: { type: 'main' },
      activeConnector: bitcoinWallet,
      showBack: false,
    });
  });

  it('opens an unattached Bitcoin deposit in the wallet stack and returns to main', () => {
    const state = showWalletView(
      getInitialWalletOverlayState(),
      { type: 'unattachedBitcoin', recordId: 42 },
      undefined,
    );

    expect(state).toEqual({
      centerView: { type: 'unattachedBitcoin', recordId: 42 },
      activeConnector: undefined,
      showBack: true,
    });
    expect(closeWalletView(state)).toEqual({
      centerView: { type: 'main' },
      activeConnector: undefined,
      showBack: false,
    });
  });

  it('lists deposits in discovery order and archives returns without retaining lock funding', () => {
    const bitcoinLocks = createStore();
    bitcoinLocks.utxoTracking.data = reactive(bitcoinLocks.utxoTracking.data);
    bitcoinLocks.releases.data = reactive(bitcoinLocks.releases.data);
    const lock = createLock({
      uuid: 'unattached-deposits',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-09-13T00:00:00.000Z',
    });
    bitcoinLocks.data.locksByLockId[lock.lockId!] = lock;
    const wallet = new WalletForBitcoin(
      () => bitcoinLocks,
      () => lock.ownerAccount!,
      {} as never,
    );
    expect(getUnattachedBitcoinView(wallet)).toBe('main');

    const older: IBitcoinUtxoRecord = {
      id: 201,
      lockId: lock.lockId!,
      txid: `0x${'a'.repeat(64)}`,
      vout: 0,
      satoshis: 50_000n,
      network: 'testnet',
      status: BitcoinUtxoStatus.Orphaned,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt: new Date('2026-09-13T00:01:00.000Z'),
      firstSeenBitcoinHeight: 100,
      createdAt: new Date('2026-09-13T00:01:00.000Z'),
      updatedAt: new Date('2026-09-13T00:01:00.000Z'),
    };
    bitcoinLocks.utxoTracking.load([older]);
    expect(getUnattachedBitcoinView(wallet)).toEqual({ type: 'unattachedBitcoin', recordId: older.id });

    const newer = { ...older, id: 202, vout: 1, updatedAt: new Date('2026-09-13T00:02:00.000Z') };
    bitcoinLocks.utxoTracking.load([older, newer]);
    expect(getUnattachedBitcoinView(wallet)).toBe('unattachedBitcoinList');
    expect(wallet.getUnattachedDeposits().map(record => record.id)).toEqual([202, 201]);

    older.updatedAt = new Date('2026-09-13T00:03:00.000Z');
    older.isDepositAcknowledged = true;
    expect(wallet.getUnattachedDeposits().map(record => record.id)).toEqual([202, 201]);

    const detail = showWalletView(
      getInitialWalletOverlayState(),
      { type: 'unattachedBitcoin', recordId: newer.id },
      undefined,
    );
    expect(closeWalletView(detail)?.centerView).toEqual({ type: 'main' });
    expect(showWalletView(detail, 'main', undefined).centerView).toEqual({ type: 'main' });

    const list = showWalletView(detail, 'unattachedBitcoinList', undefined);
    expect(list.centerView).toEqual({ type: 'unattachedBitcoinList' });
    expect(closeWalletView(list)?.centerView).toEqual({ type: 'main' });

    const history = computed(() => wallet.getUnattachedDeposits({ includeReturned: true }));
    expect(history.value.map(record => record.id)).toEqual([202, 201]);

    const trackedNewer = bitcoinLocks.utxoTracking.getUtxoRecordById(newer.id)!;
    trackedNewer.spendStatus = BitcoinUtxoSpendStatus.Spent;
    expect(getUnattachedBitcoinView(wallet)).toEqual({ type: 'unattachedBitcoin', recordId: older.id });
    expect(history.value.map(record => record.id)).toEqual([202, 201]);

    const completedReturn: IBitcoinReleaseRecord = {
      id: 'completed-deposit-return',
      kind: BitcoinReleaseKind.Cooperative,
      lockId: lock.lockId!,
      sendId: 'completed-deposit-return',
      status: BitcoinReleaseStatus.Complete,
      inputUtxoIds: [newer.id],
      toScriptPubkey: `0x0014${'2'.repeat(40)}`,
      bitcoinNetworkFee: 500n,
      destinationSatoshis: newer.satoshis - 500n,
      changeSatoshis: 0n,
      vaultSignatures: [],
      createdAt: newer.createdAt,
      updatedAt: newer.updatedAt,
    };
    bitcoinLocks.releases.data.releasesById[completedReturn.id] = completedReturn;
    expect(history.value.map(record => record.id)).toEqual([202, 201]);
    expect(wallet.getUnattachedDeposits().map(record => record.id)).toEqual([201]);

    // A newly accepted funding output must leave the detail/list even if it was previously below minimum.
    const trackedOlder = bitcoinLocks.utxoTracking.getUtxoRecordById(older.id)!;
    trackedOlder.status = BitcoinUtxoStatus.SeenOnMempool;
    trackedOlder.fundingRejectionReason = 'BelowMinimum';
    expect(history.value.map(record => record.id)).toEqual([202, 201]);
    trackedOlder.status = BitcoinUtxoStatus.FundingUtxo;
    expect(history.value.map(record => record.id)).toEqual([202]);
    expect(getUnattachedBitcoinView(wallet)).toBe('main');

    // Funding is never deposit-return history, even if a stale return record refers to that output.
    trackedNewer.status = BitcoinUtxoStatus.FundingUtxo;
    expect(history.value).toEqual([]);
  });

  it('labels cross-network transfers as moves', () => {
    expect(WALLET_MOVE_LABEL).toBe('MOVE');
  });

  it('keeps an observed UTXO on an older channel as pending inbound funding', () => {
    const bitcoinLocks = createStore();
    const lock = createLock({
      uuid: 'multi-utxo-lock',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-09-13T00:00:00.000Z',
    });
    lock.fundedSatoshis = 5_000_000n;
    lock.fundingUtxoIds = [1];
    bitcoinLocks.data.locksByLockId[lock.lockId!] = lock;

    const firstSeenAt = new Date('2026-09-13T00:01:00.000Z');
    const observedUtxo = {
      id: 2,
      lockId: lock.lockId!,
      txid: 'b'.repeat(64),
      vout: 1,
      satoshis: 5_000_000n,
      network: 'testnet',
      status: BitcoinUtxoStatus.SeenOnMempool,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt,
      firstSeenBitcoinHeight: 101,
      createdAt: firstSeenAt,
      updatedAt: firstSeenAt,
    };
    bitcoinLocks.utxoTracking.load([
      {
        id: 1,
        lockId: lock.lockId!,
        txid: 'a'.repeat(64),
        vout: 0,
        satoshis: 5_000_000n,
        network: 'testnet',
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        firstSeenAt,
        firstSeenBitcoinHeight: 100,
        createdAt: firstSeenAt,
        updatedAt: firstSeenAt,
      },
      observedUtxo,
    ]);
    vi.spyOn(bitcoinLocks, 'isSecuritizationHoldExpired').mockReturnValue(true);
    const wallet = new WalletForBitcoin(
      () => bitcoinLocks,
      () => lock.ownerAccount!,
      {} as never,
    );

    expect(wallet.getPendingInboundUtxos()).toEqual([observedUtxo]);
    expect(getBitcoinDepositAttention(wallet)).toBeUndefined();
  });

  it('does not show partial-release change as inbound wallet funding', () => {
    const bitcoinLocks = createStore();
    const lock = createLock({
      uuid: 'partial-release-lock',
      utxoId: 7,
      status: BitcoinLockStatus.Releasing,
      createdAt: '2026-09-13T00:00:00.000Z',
    });
    lock.activeReleaseId = 'lock:7:1';
    bitcoinLocks.data.locksByLockId[lock.lockId!] = lock;

    const firstSeenAt = new Date('2026-09-13T00:01:00.000Z');
    const change = {
      id: 2,
      lockId: lock.lockId!,
      txid: `0x${'b'.repeat(64)}`,
      vout: 1,
      satoshis: 4_000_000n,
      network: 'testnet',
      status: BitcoinUtxoStatus.SeenOnMempool,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt,
      firstSeenBitcoinHeight: 101,
      createdAt: firstSeenAt,
      updatedAt: firstSeenAt,
    };
    bitcoinLocks.utxoTracking.load([change]);
    const release = {
      id: lock.activeReleaseId,
      kind: BitcoinReleaseKind.Lock,
      lockId: lock.lockId!,
      sendId: lock.activeReleaseId,
      releaseNumber: 1,
      status: BitcoinReleaseStatus.ConfirmingOnBitcoin,
      inputUtxoIds: [1],
      toScriptPubkey: `0x0014${'a'.repeat(40)}`,
      bitcoinNetworkFee: 1_000n,
      destinationSatoshis: 5_999_000n,
      expectedTransactionId: change.txid,
      changeSatoshis: change.satoshis,
      vaultSignatures: [],
      createdAt: firstSeenAt,
      updatedAt: firstSeenAt,
    } satisfies IBitcoinReleaseRecord;
    vi.spyOn(bitcoinLocks.releases, 'getActiveForLock').mockReturnValue(release);
    const wallet = new WalletForBitcoin(
      () => bitcoinLocks,
      () => lock.ownerAccount!,
      {} as never,
    );

    expect(wallet.getPendingInboundUtxos()).toEqual([]);
  });

  it('selects the current channel by its securitization hold rather than its guarantee', () => {
    const bitcoinLocks = createStore();
    const expired = createLock({
      uuid: 'expired-hold',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-09-13T00:00:00.000Z',
    });
    const current = createLock({
      uuid: 'current-hold',
      utxoId: 8,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-09-13T00:01:00.000Z',
    });
    const released = createLock({
      uuid: 'released-hold',
      utxoId: 9,
      status: BitcoinLockStatus.Released,
      createdAt: '2026-09-13T00:02:00.000Z',
    });
    current.securitizationCoverageMicrogons = 0n;
    bitcoinLocks.data.locksByLockId[expired.lockId!] = expired;
    bitcoinLocks.data.locksByLockId[current.lockId!] = current;
    bitcoinLocks.data.locksByLockId[released.lockId!] = released;
    vi.spyOn(bitcoinLocks, 'isSecuritizationHoldExpired').mockImplementation(lock => lock === expired);

    const wallet = new WalletForBitcoin(
      () => bitcoinLocks,
      () => current.ownerAccount!,
      {} as never,
    );

    expect(wallet.getChannelsWithActiveSecuritizationHold()).toEqual([current]);

    const other = createLock({
      uuid: 'other-vault',
      utxoId: 10,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-09-14',
    });
    other.vaultId = current.vaultId + 1;
    bitcoinLocks.data.locksByLockId[other.lockId!] = other;
    expect(wallet.getChannelsWithActiveSecuritizationHold()).toEqual([other, current]);
    expect(wallet.getChannelsWithActiveSecuritizationHold(current.vaultId)).toEqual([current]);
    expect(wallet.getChannelsWithActiveSecuritizationHold(undefined, current.uuid)).toEqual([current]);
    expect(wallet.getChannelsWithActiveSecuritizationHold(other.vaultId, current.uuid)).toEqual([]);
  });

  it('excludes the destination channel from Bitcoin sources as the destination changes', () => {
    const bitcoinLocks = createStore();

    const upstream = createLock({
      uuid: 'upstream-source',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-09-13T00:00:00.000Z',
    });
    const own = createLock({
      uuid: 'own-destination',
      utxoId: 8,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-09-13T00:00:00.000Z',
    });

    own.scriptDetails!.p2wshScriptHashHex = `0x0020${'2'.repeat(64)}`;
    bitcoinLocks.data.locksByLockId[7] = upstream;
    bitcoinLocks.data.locksByLockId[8] = own;

    const wallet = new WalletForBitcoin(
      () => bitcoinLocks,
      () => upstream.ownerAccount!,
      {} as never,
    );

    const destinationScript = reactive({ value: own.scriptDetails!.p2wshScriptHashHex });
    const sources = computed(() => wallet.getSendableChannels(destinationScript.value));
    const available = computed(() => sources.value.reduce((total, channel) => total + channel.fundedSatoshis, 0n));

    expect(sources.value).toEqual([upstream]);
    expect(available.value).toBe(upstream.fundedSatoshis);

    destinationScript.value = upstream.scriptDetails!.p2wshScriptHashHex;
    expect(sources.value).toEqual([own]);
    expect(available.value).toBe(own.fundedSatoshis);

    destinationScript.value = '';
    expect(sources.value).toEqual([upstream, own]);
  });

  it('only offers a vault channel for reuse while its address can still accept the intended Bitcoin', () => {
    const bitcoinLocks = createStore();
    const channel = createLock({
      uuid: 'vault-channel',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-09-13T00:00:00.000Z',
    });
    channel.vaultId = 7;
    channel.microgonsAtTargetPerBtc = 1_000_000n;
    channel.securitizationCoverageMicrogons = 1_000_000n;
    channel.fundedSatoshis = 100_000_000n;
    bitcoinLocks.data.locksByLockId[channel.lockId!] = channel;
    const holdExpired = vi.spyOn(bitcoinLocks, 'isSecuritizationHoldExpired').mockReturnValue(true);
    const wallet = new WalletForBitcoin(
      () => bitcoinLocks,
      () => channel.ownerAccount!,
      {} as never,
    );
    vi.spyOn(wallet, 'getRemainingChannelCoverage').mockImplementation(lock => {
      return (lock.securitizationCoverageMicrogons ?? 0n) > 1_000_000n ? 1_000_000n : 0n;
    });

    expect(wallet.findReusableChannelLock({ vaultId: 7, isOwnedVault: false })).toBeUndefined();

    channel.securitizationCoverageMicrogons = 2_000_000n;
    expect(wallet.findReusableChannelLock({ vaultId: 7, isOwnedVault: false })).toBe(channel);
    expect(wallet.findReusableChannelLock({ vaultId: 7, isOwnedVault: true })).toBeUndefined();

    channel.securitizationCoverageMicrogons = 1_000_000n;
    holdExpired.mockReturnValue(false);
    expect(wallet.findReusableChannelLock({ vaultId: 7, isOwnedVault: true })).toBe(channel);

    const pending = createLock({
      uuid: 'pending-same-vault',
      utxoId: 8,
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      createdAt: '2026-09-14T00:00:00.000Z',
    });
    pending.vaultId = 7;
    bitcoinLocks.data.locksByLockId[pending.lockId!] = pending;
    expect(wallet.findReusableChannelLock({ vaultId: 7, isOwnedVault: true })).toBe(channel);

    holdExpired.mockReturnValue(true);
    expect(wallet.findReusableChannelLock({ vaultId: 7, isOwnedVault: true })).toBe(pending);
    channel.status = BitcoinLockStatus.LockPendingFunding;
    channel.securitizationCoverageMicrogons = 0n;
    channel.fundedSatoshis = 0n;
    expect(wallet.findReusableChannelLock({ vaultId: 7, isOwnedVault: false })).toBe(channel);
  });

  it("does not replace a requested vault with another vault's reusable channel", async () => {
    const bitcoinLocks = createStore();
    const existing = createLock({
      uuid: 'upstream-channel',
      utxoId: 7,
      status: BitcoinLockStatus.LockPendingFunding,
      createdAt: '2026-09-13T00:00:00.000Z',
    });
    existing.vaultId = 7;
    const created = createLock({
      uuid: 'owned-vault-channel',
      utxoId: 8,
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      createdAt: '2026-09-13T00:01:00.000Z',
    });
    created.vaultId = 8;
    bitcoinLocks.data.locksByLockId[existing.lockId!] = existing;
    vi.spyOn(bitcoinLocks, 'isSecuritizationHoldExpired').mockReturnValue(false);
    vi.spyOn(bitcoinLocks, 'getLockByUuid').mockReturnValue(created);
    const bitcoinLockCreate = {
      submit: vi.fn(async () => ({ tx: { metadataJson: { bitcoin: { uuid: created.uuid } } } })),
    };
    const wallet = new WalletForBitcoin(
      () => bitcoinLocks,
      () => existing.ownerAccount!,
      bitcoinLockCreate as never,
    );
    vi.spyOn(wallet, 'getMaximumChannelLiquidity').mockResolvedValue(1_000_000n);

    await expect(
      wallet.createChannel({
        vault: { vaultId: 8 } as never,
        liquidityMicrogons: 0n,
        txSigner: { address: existing.ownerAccount! } as never,
        isOwnedVault: true,
      }),
    ).resolves.toBe(created);
    expect(bitcoinLockCreate.submit).toHaveBeenCalledOnce();
  });
});
