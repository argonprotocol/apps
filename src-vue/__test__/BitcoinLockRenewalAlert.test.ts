// @vitest-environment vue-client
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { h, nextTick, reactive, ref } from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { BitcoinLock, TxResult, Vault, createDeferred, type MainchainClients } from '@argonprotocol/apps-core';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { toPlain } from '@argonprotocol/runtime-client';
import { BitcoinNetwork, Transaction } from '@argonprotocol/bitcoin';
import { getAccountSecurity, getWalletKeys } from '../stores/wallets.ts';
import { getVaults } from '../stores/vaults.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { TransactionInfo } from '../lib/TransactionInfo.ts';
import { ExtrinsicType, TransactionStatus } from '../interfaces/ITransactionRecord.ts';
import type { Config } from '../lib/Config.ts';
import type { IBitcoinLockExpiryNotice } from '../lib/Alerts.ts';
import { BitcoinLockStatus } from '../interfaces/IBitcoinLockRecord.ts';
import BitcoinLockRenewalNotice from '../wallets/components/BitcoinLockRenewalNotice.vue';
import WalletViewBitcoinRenewal from '../wallets/components/WalletViewBitcoinRenewal.vue';
import {
  BitcoinLockRenew,
  BitcoinLockRenewFeesExpiredError,
  type IBitcoinLockRenewMetadata,
} from '../lib/txs/BitcoinLock.renew.ts';
import { getBitcoinLocks, getBitcoinTransactionOperations } from '../stores/bitcoin.ts';
import { createVueTestRenderer, findByTestId, renderedText } from './helpers/vueRenderer.ts';
import { createCurrentLock, createLock, createStore, DEFAULT_BITCOIN_LOCK_CONFIG } from './helpers/bitcoin.ts';
import { BITCOIN_BLOCK_MILLIS } from '../lib/Env.ts';

vi.mock('../stores/wallets.ts', () => ({ getWalletKeys: vi.fn(), getAccountSecurity: vi.fn() }));
vi.mock('../stores/bitcoin.ts', async importOriginal => ({
  ...(await importOriginal()),
  getBitcoinLocks: vi.fn(),
  getBitcoinTransactionOperations: vi.fn(),
}));
vi.mock('../stores/vaults.ts', () => ({ getVaults: vi.fn() }));
vi.mock('../stores/transactions.ts', () => ({ getTransactionTracker: () => ({ data: { txInfos: [] } }) }));
vi.mock('../stores/config.ts', () => ({ getConfig: () => ({ returnMetric: 'APY' }) }));
vi.mock('../assets/alert.svg?component', () => ({ default: { render: () => h('svg') } }));
vi.mock('../components/Tooltip.vue', () => ({
  default: {
    setup:
      (_props: unknown, { slots }: { slots: Record<string, () => unknown> }) =>
      () =>
        slots.default?.(),
  },
}));
vi.mock('../wallets/components/WalletHeader.vue', () => ({ default: { render: () => h('header') } }));
vi.mock('../stores/currency.ts', async () => {
  const { Currency, UnitOfMeasurement } = await import('../lib/Currency.ts');
  const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients, {} as Config);
  currency.setKey(UnitOfMeasurement.ARGN, false);
  currency.microgonsPer.BTC = 68_000_000_000n;
  return { getCurrency: () => currency };
});

dayjs.extend(utc);
const authenticate = vi.fn<ReturnType<typeof getAccountSecurity>['authenticate']>(async () => undefined);

beforeEach(() => {
  vi.mocked(getWalletKeys).mockReturnValue(createMockWalletKeys('//Alice'));
  const rawVault = getOfflineRegistry().createType('ArgonPrimitivesVault');
  const vault = new Vault(1, toPlain(rawVault) as ConstructorParameters<typeof Vault>[1], 1_000);
  vi.mocked(getVaults, { partial: true }).mockReturnValue({
    vaultsById: { 1: vault },
    operatorNamesByVaultId: {},
  });
  authenticate.mockReset().mockResolvedValue(undefined);
  vi.mocked(getAccountSecurity, { partial: true }).mockReturnValue({ authenticate });
});

it('reopens a native renewal and follows cancellation and settlement while mounted', async () => {
  const locks = createStore();
  locks.data = reactive(locks.data);
  const lock = createLock({
    uuid: 'pending-renewal',
    utxoId: 7,
    status: BitcoinLockStatus.LockFunded,
    createdAt: '2026-01-01',
  });
  locks.data.locksByLockId[7] = lock;
  const request = {
    successorLockId: 8,
    bitcoinNetworkFee: 100n,
    redemptionAmount: 0n,
    expectedTransactionId: `0x${'01'.repeat(32)}`,
    ownerSignatures: [],
    expiresAtBitcoinHeight: 1_000,
  };
  const rollover = {
    lock: new BitcoinLock(createCurrentLock({ lockId: 7 })),
    successor: new BitcoinLock(createCurrentLock({ lockId: 8, fundedSatoshis: 0n })),
    request,
    acceptance: null,
    settlement: null,
  };
  locks.data.pendingRollovers = [rollover];
  vi.mocked(getBitcoinLocks).mockReturnValue(locks);
  const prepare = vi.fn<BitcoinLockRenew['prepare']>().mockRejectedValue(new Error('A renewal is already pending.'));
  vi.mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({
    bitcoinLockRenew: Object.assign(Object.create(BitcoinLockRenew.prototype) as BitcoinLockRenew, {
      prepare,
      getPending: () => undefined,
    }),
  });
  const { renderer, root } = createVueTestRenderer();
  const app = renderer.createApp(WalletViewBitcoinRenewal, { lockUuid: lock.uuid, isDragging: false });
  app.mount(root);
  onTestFinished(() => app.unmount());
  await vi.waitFor(() => expect(renderedText(root)).toContain('Waiting for cosigner'));
  expect(prepare).not.toHaveBeenCalled();
  expect(authenticate).not.toHaveBeenCalled();

  // Canceling an unaccepted request is not a completed renewal.
  locks.data.pendingRollovers = [];
  await vi.waitFor(() => expect(renderedText(root)).toContain('Renewal request is no longer active'));
  expect(renderedText(root)).not.toContain('Renewal complete');

  // Acceptance of an earlier fee version cannot approve the current proposal.
  locks.data.pendingRollovers = [
    {
      ...rollover,
      acceptance: {
        request: { ...request, expectedTransactionId: `0x${'02'.repeat(32)}` },
        acceptedAtBlockNumber: 10,
        repaidBitcoinNetworkFee: 100n,
      },
    },
  ];
  await vi.waitFor(() => expect(renderedText(root)).toContain('Waiting for cosigner'));
  locks.data.pendingRollovers = [
    { ...rollover, acceptance: { request, acceptedAtBlockNumber: 11, repaidBitcoinNetworkFee: 100n } },
  ];
  await vi.waitFor(() => expect(renderedText(root)).toContain('Waiting for Bitcoin confirmation'));
  expect(renderedText(root)).not.toContain('Your cosigner');
  locks.data.locksByLockId[8] = {
    ...createLock({ uuid: 'renewed-lock', utxoId: 8, status: BitcoinLockStatus.LockFunded, createdAt: '2026-01-02' }),
    renewedFromLockId: 7,
  };
  locks.data.pendingRollovers = [];
  await vi.waitFor(() => expect(renderedText(root)).toContain('Renewal complete'));
  expect(prepare).not.toHaveBeenCalled();
});

it.each([false, true])('reviews one renewal and resumes publication (own vault: %s)', async ownsVault => {
  if (ownsVault) getVaults().vaultsById[1].operatorAccountId = getWalletKeys().vaultingAddress;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-07T16:00:00Z'));
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const cached = createLock({
    uuid: 'review-lock',
    utxoId: 7,
    status: BitcoinLockStatus.LockFunded,
    createdAt: '2026-01-01',
  });
  const locks = createStore();
  locks.data = reactive(locks.data);
  const config = vi.spyOn(locks, 'config', 'get').mockReturnValue(DEFAULT_BITCOIN_LOCK_CONFIG);
  onTestFinished(() => config.mockRestore());
  locks.data.oracleBitcoinBlockHeight = 1_000;
  cached.scriptDetails!.vaultClaimHeight = 1_000 + Math.ceil((27 * 24 * 60 * 60_000) / BITCOIN_BLOCK_MILLIS);
  locks.data.locksByLockId[7] = cached;
  locks.data.pendingRollovers = [];
  locks.data.bitcoinNetwork = BitcoinNetwork.Regtest;
  vi.mocked(getBitcoinLocks).mockReturnValue(locks);
  const lock = new BitcoinLock(createCurrentLock({ fundedSatoshis: 20_000n }));
  let result: Awaited<ReturnType<BitcoinLockRenew['prepare']>> = {
    lock,
    includesVaultCosign: ownsVault,
    quote: {
      currentVaultClaimHeight: lock.vaultClaimHeight,
      vaultClaimHeight: 53_000,
      openClaimHeight: 54_000,
      psbt: new Transaction(),
      bitcoinNetworkFee: 2_000n,
      microgonsAtTargetPerBtc: 1_000n,
      redemptionAmount: 1_500_000n,
    },
    txFeePlusTip: 20_000n,
    expiresAt: Date.now() + 60_000,
    renewalTermBlocks: 52_560,
    currentExpirationAt: Date.UTC(2027, 0, 3, 16),
    actionDueAt: Date.UTC(2026, 11, 24, 16),
    newActionDueAt: Date.UTC(2027, 11, 24, 16),
    canAfford: true,
  } as Awaited<ReturnType<BitcoinLockRenew['prepare']>>;
  const pending = createDeferred<typeof result>();
  const load = vi
    .fn<BitcoinLockRenew['prepare']>()
    .mockRejectedValueOnce(new Error('Quote RPC unavailable'))
    .mockReturnValueOnce(pending.promise)
    .mockImplementation(async () => result);
  const operation = Object.assign(Object.create(BitcoinLockRenew.prototype) as BitcoinLockRenew, {
    prepare: load,
    getPending: vi.fn<BitcoinLockRenew['getPending']>(() => undefined),
    submit: vi.fn<BitcoinLockRenew['submit']>(),
    resume: vi.fn<BitcoinLockRenew['resume']>(),
  });
  vi.mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({ bitcoinLockRenew: operation });
  const { root, renderer } = createVueTestRenderer();
  const lockUuid = ref<string>();
  const app = renderer.createApp({
    render: () => {
      if (lockUuid.value) return h(WalletViewBitcoinRenewal, { lockUuid: lockUuid.value, isDragging: false });
      return null;
    },
  });
  onTestFinished(() => app.unmount());
  app.mount(root);
  expect(renderedText(root)).toBe('');
  expect(load).not.toHaveBeenCalled();

  lockUuid.value = cached.uuid;
  await vi.waitFor(() => expect(renderedText(root)).toContain('Quote RPC unavailable'));
  const retry = findByTestId(root, 'WalletViewBitcoinRenewal.retry')!;
  (retry.props.onClick as () => void)();
  await nextTick();
  expect(renderedText(root)).toContain('Cost of Renewal');
  expect(renderedText(root)).toContain('Loading renewal fees');
  expect(renderedText(root)).toContain('0.0001 BTC lock');
  expect(renderedText(root)).toContain('Jan 3, 2027');
  expect(findByTestId(root, 'WalletViewBitcoinRenewal.approve')?.props.disabled).toBe(true);
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  lockUuid.value = undefined;
  await nextTick();
  expect(renderedText(root)).toBe('');

  lockUuid.value = cached.uuid;
  await vi.waitFor(() => expect(renderedText(root)).toContain('Cost of Renewal'));
  pending.resolve({ ...result, txFeePlusTip: 90_000n });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(renderedText(root)).toContain('0.0002 BTC lock');
  expect(renderedText(root)).toContain('1.52 ARGN');
  if (ownsVault) {
    expect(renderedText(root)).not.toContain('It requires a cosignature');
    expect(renderedText(root)).not.toContain('vault approval');
    expect(renderedText(root)).not.toContain('Collect');
  } else {
    expect(renderedText(root)).toContain('It requires a cosignature');
    expect(renderedText(root)).not.toContain('No separate Collect action');
  }
  expect(findByTestId(root, 'WalletViewBitcoinRenewal.approve')?.props.disabled).toBe(false);
  expect(authenticate).not.toHaveBeenCalled();

  const txResult = new TxResult({
    accountAddress: (await getWalletKeys().getLiquidLockingSigner()).address,
    method: {},
    nonce: 0,
    signedHash: `0x${'01'.repeat(32)}`,
    submittedTime: new Date(),
    submittedAtBlockNumber: 10,
  });
  let info = new TransactionInfo<IBitcoinLockRenewMetadata>({
    tx: {
      id: 1,
      status: TransactionStatus.InBlock,
      extrinsicHash: txResult.extrinsic.signedHash,
      extrinsicMethodJson: {},
      extrinsicType: ExtrinsicType.BitcoinRequestRenewal,
      metadataJson: result.metadata,
      accountAddress: txResult.extrinsic.accountAddress,
      submittedAtTime: new Date(),
      submittedAtBlockHeight: 10,
      submissionErrorJson: undefined,
      txTip: 0n,
      txFeePlusTip: 20_000n,
      blockHeight: 11,
      blockHash: `0x${'02'.repeat(32)}`,
      blockTime: new Date(),
      blockExtrinsicIndex: 0,
      blockExtrinsicEventsJson: [],
      blockExtrinsicErrorJson: undefined,
      finalizedHeadHeight: 10,
      finalizedHeadTime: new Date(),
      isFinalized: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    txResult,
  });
  let processing = info.createPostProcessor();
  operation.submit.mockResolvedValue(info);

  // A quote left open must refresh before authentication or submission.
  vi.setSystemTime(result.expiresAt);
  result = { ...result, expiresAt: Date.now() + 60_000, txFeePlusTip: 30_000n };
  await (findByTestId(root, 'WalletViewBitcoinRenewal.approve')!.props.onClick as () => Promise<void>)();
  expect(renderedText(root)).toContain('1.53 ARGN');
  expect(renderedText(root)).toContain('Renewal terms changed');
  expect(authenticate).not.toHaveBeenCalled();
  expect(operation.submit).not.toHaveBeenCalled();

  // Authentication can also outlive the quote; refreshed terms need a new approval.
  const delayedAuthorization = createDeferred<void>();
  authenticate.mockReturnValueOnce(delayedAuthorization.promise);
  const expiredApproval = (
    findByTestId(root, 'WalletViewBitcoinRenewal.approve')!.props.onClick as () => Promise<void>
  )();
  vi.setSystemTime(result.expiresAt);
  result = { ...result, expiresAt: Date.now() + 60_000, txFeePlusTip: 40_000n };
  delayedAuthorization.resolve();
  await expiredApproval;
  expect(renderedText(root)).toContain('1.54 ARGN');
  expect(findByTestId(root, 'WalletViewBitcoinRenewal.approve')?.props.disabled).toBe(false);
  expect(operation.submit).not.toHaveBeenCalled();

  // A protocol term change needs review even when costs and displayed dates match.
  vi.setSystemTime(result.expiresAt);
  result = { ...result, expiresAt: Date.now() + 60_000, renewalTermBlocks: result.renewalTermBlocks + 1 };
  await (findByTestId(root, 'WalletViewBitcoinRenewal.approve')!.props.onClick as () => Promise<void>)();
  expect(renderedText(root)).toContain('Renewal terms changed');
  expect(findByTestId(root, 'WalletViewBitcoinRenewal.approve')?.props.disabled).toBe(false);
  expect(authenticate).toHaveBeenCalledTimes(1);
  expect(operation.submit).not.toHaveBeenCalled();

  const authorization = createDeferred<void>();
  authenticate.mockReturnValueOnce(authorization.promise);
  const cancelledApproval = (
    findByTestId(root, 'WalletViewBitcoinRenewal.approve')!.props.onClick as () => Promise<void>
  )();
  lockUuid.value = undefined;
  await nextTick();
  authorization.resolve();
  await cancelledApproval;
  expect(operation.submit).not.toHaveBeenCalled();

  lockUuid.value = cached.uuid;
  await vi.waitFor(() => expect(renderedText(root)).toContain('Cost of Renewal'));
  // Aged fees that are unchanged should renew on this click without another review.
  vi.setSystemTime(result.expiresAt);
  result = {
    ...result,
    expiresAt: Date.now() + 60_000,
    newActionDueAt: result.newActionDueAt + 5_000,
    quote: {
      ...result.quote,
      vaultClaimHeight: result.quote.vaultClaimHeight + 1,
      openClaimHeight: result.quote.openClaimHeight + 1,
    },
  };
  operation.submit.mockImplementationOnce(async () => {
    vi.setSystemTime(result.expiresAt);
    result = { ...result, expiresAt: Date.now() + 60_000 };
    throw new BitcoinLockRenewFeesExpiredError();
  });
  await (findByTestId(root, 'WalletViewBitcoinRenewal.approve')!.props.onClick as () => Promise<void>)();
  await nextTick();
  expect(renderedText(root)).toContain('Waiting for confirmation on Argon');
  expect(findByTestId(root, 'WalletViewBitcoinRenewal.approve')).toBeUndefined();
  expect(authenticate).toHaveBeenCalledTimes(3);
  expect(operation.submit).toHaveBeenCalledTimes(2);
  expect(operation.submit.mock.calls[1][1]).toBe(result);

  const preparationsBeforeReopen = load.mock.calls.length;
  lockUuid.value = undefined;
  await nextTick();
  operation.getPending.mockReturnValueOnce(info);
  lockUuid.value = cached.uuid;
  await vi.waitFor(() => expect(renderedText(root)).toContain('Waiting for confirmation on Argon'));
  expect(load).toHaveBeenCalledTimes(preparationsBeforeReopen);
  expect(findByTestId(root, 'WalletViewBitcoinRenewal.approve')).toBeUndefined();

  // An in-block rejection can arrive before its final waiter; a replacement must own the view.
  const priorInfo = info;
  const priorProcessing = processing;
  priorInfo.txResult.extrinsicError = new Error('Earlier attempt rejected');
  await vi.waitFor(() => expect(renderedText(root)).toContain('Earlier attempt rejected'));
  info = new TransactionInfo<IBitcoinLockRenewMetadata>({
    tx: { ...priorInfo.tx, id: 4 },
    txResult: new TxResult({ ...txResult.extrinsic, signedHash: `0x${'05'.repeat(32)}` }),
  });
  processing = info.createPostProcessor();
  operation.submit.mockResolvedValueOnce(info);
  (findByTestId(root, 'WalletViewBitcoinRenewal.retryRequest')!.props.onClick as () => void)();
  await vi.waitFor(() => expect(renderedText(root)).toContain('Cost of Renewal'));
  await (findByTestId(root, 'WalletViewBitcoinRenewal.approve')!.props.onClick as () => Promise<void>)();
  await vi.waitFor(() => expect(operation.submit).toHaveBeenCalledTimes(3));
  priorProcessing.reject(new Error('Earlier attempt rejected'));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(renderedText(root)).not.toContain('Earlier attempt rejected');
  expect(renderedText(root)).toContain('Waiting for confirmation on Argon');

  info.tx.isFinalized = true;
  info.finalizedHeadHeight = 15;
  expect(renderedText(root)).not.toContain('Renewal request confirmed');
  processing.reject(new Error('Local publication failed'));
  await vi.waitFor(() => expect(renderedText(root)).toContain('Local publication failed'));
  lockUuid.value = undefined;
  await nextTick();
  operation.getPending.mockReturnValue(info);
  let repair = processing;
  operation.resume.mockImplementation(() => {
    repair = info.createPostProcessor();
  });
  load.mockRejectedValue(new Error('A second request must not be prepared'));
  lockUuid.value = cached.uuid;
  await vi.waitFor(() => expect(operation.resume).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(renderedText(root)).toContain('Waiting for confirmation on Argon'));
  expect(renderedText(root)).not.toContain('A second request must not be prepared');
  repair.resolve();
  await vi.waitFor(() => expect(renderedText(root)).toContain('Renewal request confirmed'));
  expect(renderedText(root)).not.toContain('Renewal complete');
  expect(authenticate).toHaveBeenCalledTimes(4);
  expect(operation.submit).toHaveBeenCalledTimes(3);

  // A later native rejection requires new terms before another approval.
  const rejectedInfo = new TransactionInfo<IBitcoinLockRenewMetadata>({
    tx: {
      ...info.tx,
      id: 2,
      isFinalized: true,
      status: TransactionStatus.Finalized,
      blockExtrinsicErrorJson: { message: 'The renewal quote changed.' },
    },
    txResult: new TxResult({ ...txResult.extrinsic, signedHash: `0x${'03'.repeat(32)}` }),
  });
  const rejectedProcessing = rejectedInfo.createPostProcessor();
  operation.getPending.mockReturnValue(undefined);
  load.mockResolvedValue(result);
  operation.submit.mockResolvedValueOnce(rejectedInfo);
  lockUuid.value = undefined;
  await nextTick();
  lockUuid.value = cached.uuid;
  await vi.waitFor(() => expect(renderedText(root)).toContain('Cost of Renewal'));
  await (findByTestId(root, 'WalletViewBitcoinRenewal.approve')!.props.onClick as () => Promise<void>)();
  rejectedProcessing.reject(new Error('The renewal quote changed.'));
  await vi.waitFor(() => expect(renderedText(root)).toContain('The renewal quote changed.'));
  load.mockResolvedValue({ ...result, txFeePlusTip: 50_000n });
  (findByTestId(root, 'WalletViewBitcoinRenewal.retryRequest')!.props.onClick as () => void)();
  await vi.waitFor(() => expect(renderedText(root)).toContain('1.55 ARGN'));
  expect(authenticate).toHaveBeenCalledTimes(5);
  expect(operation.submit).toHaveBeenCalledTimes(4);

  // Confirmation can finish before the view subscribes to the returned receipt.
  const confirmedInfo = new TransactionInfo<IBitcoinLockRenewMetadata>({
    tx: { ...info.tx, id: 3, isFinalized: true, status: TransactionStatus.Finalized },
    txResult: new TxResult({ ...txResult.extrinsic, signedHash: `0x${'04'.repeat(32)}` }),
  });
  confirmedInfo.createPostProcessor().resolve();
  await confirmedInfo.waitForPostProcessing;
  operation.submit.mockResolvedValueOnce(confirmedInfo);
  await (findByTestId(root, 'WalletViewBitcoinRenewal.approve')!.props.onClick as () => Promise<void>)();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(renderedText(root)).toContain('Renewal request confirmed');
  expect(renderedText(root)).not.toContain('Your cosigner must still accept');
  expect(renderedText(root)).not.toContain('Waiting for confirmation on Argon');
});

it('updates whole-day urgency and rejects approval when its deadline passes during authentication', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T16:00:00Z'));
  const deadline = dayjs.utc('2026-12-06T16:00:00Z');
  const lock = createLock({
    uuid: 'synthetic-renewal-lock',
    utxoId: 7,
    status: BitcoinLockStatus.LockFunded,
    createdAt: '2026-01-01',
  });
  const notice: IBitcoinLockExpiryNotice = { lock, actionDueAt: deadline.valueOf() };
  const locks = createStore();
  locks.data = reactive(locks.data);
  const config = vi.spyOn(locks, 'config', 'get').mockReturnValue(DEFAULT_BITCOIN_LOCK_CONFIG);
  onTestFinished(() => config.mockRestore());
  locks.data.locksByLockId[7] = lock;
  locks.data.pendingRollovers = [];
  locks.data.bitcoinNetwork = BitcoinNetwork.Regtest;
  vi.mocked(getBitcoinLocks).mockReturnValue(locks);
  const currentLock = new BitcoinLock(createCurrentLock({ fundedSatoshis: lock.fundedSatoshis }));
  const operation = Object.assign(Object.create(BitcoinLockRenew.prototype) as BitcoinLockRenew, {
    getPending: () => undefined,
    submit: vi.fn<BitcoinLockRenew['submit']>(),
    prepare: vi.fn<BitcoinLockRenew['prepare']>().mockResolvedValue({
      lock: currentLock,
      quote: {
        currentVaultClaimHeight: currentLock.vaultClaimHeight,
        vaultClaimHeight: 53_000,
        openClaimHeight: 54_000,
        psbt: new Transaction(),
        bitcoinNetworkFee: 2_000n,
        microgonsAtTargetPerBtc: 1_000n,
        redemptionAmount: 1_500_000n,
      },
      expiresAt: Date.now() + 60_000,
      renewalTermBlocks: 52_560,
      currentExpirationAt: Date.UTC(2026, 11, 16, 16),
      newActionDueAt: Date.UTC(2027, 10, 24, 16),
      actionDueAt: deadline.valueOf(),
      txFeePlusTip: 20_000n,
      canAfford: true,
    } as Awaited<ReturnType<BitcoinLockRenew['prepare']>>),
  });
  vi.mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({ bitcoinLockRenew: operation });
  const { root, renderer } = createVueTestRenderer();
  const app = renderer.createApp({
    render: () =>
      h('div', [
        h(BitcoinLockRenewalNotice, { notice }),
        h(WalletViewBitcoinRenewal, { lockUuid: lock.uuid, isDragging: false }),
      ]),
  });
  onTestFinished(() => {
    app.unmount();
    vi.useRealTimers();
  });
  app.mount(root);
  await vi.advanceTimersByTimeAsync(0);
  await nextTick();
  const container = root.children[0];
  const walletNotice = container.children.find(node => node.type === 'button')!;
  const approveButton = findByTestId(root, 'WalletViewBitcoinRenewal.approve')!;
  expect(walletNotice.props.class).toContain('border-amber-300');
  expect(approveButton.props.disabled).toBe(false);

  const authorization = createDeferred<void>();
  authenticate.mockReturnValueOnce(authorization.promise);
  const approval = (approveButton.props.onClick as () => Promise<void>)();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(walletNotice.props.class).toContain('border-argon-error');

  vi.setSystemTime(deadline.toDate());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(renderedText(walletNotice)).toContain('Renewal deadline passed');
  expect(renderedText(walletNotice)).toContain('Review');
  expect(approveButton.props.disabled).toBe(true);
  expect(renderedText(root)).toContain('The renewal request deadline has passed');
  authorization.resolve();
  await approval;
  expect(operation.submit).not.toHaveBeenCalled();
});
