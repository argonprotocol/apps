import { afterEach, beforeEach, expect, it, vi, onTestFinished } from 'vitest';
import { isPermissionGranted, requestPermission, sendNotification, onAction } from '@tauri-apps/plugin-notification';
import { buyOpportunity, bidOpportunity } from './helpers/stabilizerBuy.ts';
import { PluginListener, invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useDocumentVisibility, useWindowFocus } from '@vueuse/core';

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
  invoke: vi.fn(),
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }));
vi.mock('@vueuse/core', async importOriginal => ({
  ...(await importOriginal()),
  useWindowFocus: vi.fn(),
  useDocumentVisibility: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
  onAction: vi.fn(),
}));
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal('Notification', { permission: 'default' });
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.mocked(onAction).mockResolvedValue(new PluginListener('notification', 'actionPerformed', 1));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('shares a pending permission request and sends market and bidding opportunities', async () => {
  vi.mocked(isPermissionGranted).mockResolvedValue(false);
  let grant!: () => void;
  vi.mocked(requestPermission).mockReturnValue(
    new Promise(resolve => {
      grant = () => resolve('granted');
    }),
  );
  const { notifyStabilizerBuyOpportunity, ensureNotificationPermission } = await import(
    '../lib/SystemNotifications.ts'
  );
  const sending = Promise.all([
    notifyStabilizerBuyOpportunity(() => ({ ...buyOpportunity, apy: 57.8 })),
    notifyStabilizerBuyOpportunity(() => bidOpportunity),
    ensureNotificationPermission(() => true),
  ]);
  await vi.waitFor(() => expect(requestPermission).toHaveBeenCalledTimes(1));
  vi.mocked(isPermissionGranted).mockResolvedValue(true);
  grant();
  await sending;
  expect(requestPermission).toHaveBeenCalledTimes(1);
  expect(vi.mocked(sendNotification).mock.calls.map(([notification]) => notification)).toEqual([
    {
      id: 1,
      extra: { stabilizerBuyNoticeKey: buyOpportunity.key, expiresAt: buyOpportunity.expiresAt },
      title: 'ARGN is below target',
      body: '58% estimated APY · 8% below target. Estimated purchase: 110 ARGN.',
    },
    {
      id: 2,
      extra: { stabilizerBuyNoticeKey: bidOpportunity.key, expiresAt: undefined },
      title: 'Stabilizer Buy bonus bid at risk',
      body: 'Your 100% bid currently qualifies for an estimated ₳12.00 of ₳40.00 in bonuses. Review your bid in Market Stabilizers before bidding closes.',
    },
  ]);
});

it('withholds a permission prompt after leaving the reminder and respects an explicit denial', async () => {
  let finish!: (granted: boolean) => void;
  vi.mocked(isPermissionGranted).mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve;
    }),
  );
  const { ensureNotificationPermission } = await import('../lib/SystemNotifications.ts');
  let foreground = true;
  const pending = ensureNotificationPermission(() => foreground);
  foreground = false;
  finish(false);
  expect(await pending).toBe(false);
  expect(requestPermission).not.toHaveBeenCalled();

  vi.mocked(isPermissionGranted).mockResolvedValue(false);
  vi.stubGlobal('Notification', { permission: 'denied' });
  expect(await ensureNotificationPermission(() => true)).toBe(false);
  expect(requestPermission).not.toHaveBeenCalled();
});

it('chooses one daily reminder channel, restores intent, and routes native clicks to the wallet notice', async () => {
  const { ref, reactive, nextTick } = await import('vue');
  const { Config } = await import('../lib/Config.ts');
  const { Currency, UnitOfMeasurement } = await import('../lib/Currency.ts');
  const { createTestDb } = await import('./helpers/db.ts');
  const { createLock } = await import('./helpers/bitcoin.ts');
  const { BitcoinLockStatus } = await import('../interfaces/IBitcoinLockRecord.ts');
  const { instanceChecks } = await import('../lib/Utils.ts');
  const { createVueTestRenderer } = await import('./helpers/vueRenderer.ts');
  const configStore = await import('../stores/config.ts');
  const currencyStore = await import('../stores/currency.ts');
  const { reserveOverlayZIndex, releaseOverlayZIndex } = await import('../overlays/helpers/OverlayZIndex.ts');
  const { useBitcoinLockRenewalReminder } = await import('../stores/bitcoin.ts');
  const notifications = vi.spyOn(await import('../lib/SystemNotifications.ts'), 'notifyBitcoinLockRenewal');
  const emitter = (await import('../emitters/basicEmitter.ts')).default;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 7, 12));
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const db = await createTestDb();
  onTestFinished(() => db.close());
  instanceChecks.delete(Config.prototype.constructor);
  const initialConfig = new Config(Promise.resolve(db));
  let config = reactive(initialConfig);
  await config.load();
  vi.spyOn(configStore, 'getConfig').mockReturnValue(config);
  const currency = new Currency(
    { events: { on: () => () => undefined } } as unknown as import('@argonprotocol/apps-core').MainchainClients,
    initialConfig,
  );
  currency.setKey(UnitOfMeasurement.ARGN, false);
  currency.microgonsPer.BTC = 68_000_000_000n;
  vi.spyOn(currencyStore, 'getCurrency').mockReturnValue(currency);
  const focused = ref(false);
  vi.mocked(useWindowFocus).mockReturnValue(focused);
  vi.mocked(useDocumentVisibility).mockReturnValue(ref<DocumentVisibilityState>('visible'));
  const notices = ref([
    {
      lock: {
        ...createLock({
          uuid: 'notification-lock',
          utxoId: 7,
          status: BitcoinLockStatus.LockFunded,
          createdAt: '2026-01-01',
        }),
        fundedSatoshis: 1_000_000n,
      },
      actionDueAt: new Date(2026, 11, 24, 12).valueOf(),
    },
  ]);
  const ready = ref(false);
  let reminder!: ReturnType<typeof useBitcoinLockRenewalReminder>;
  const component = {
    setup() {
      reminder = useBitcoinLockRenewalReminder(notices, ready);
      return () => null;
    },
  };
  const { root, renderer } = createVueTestRenderer();
  let app = renderer.createApp(component);
  onTestFinished(() => app.unmount());
  let click!: Parameters<typeof onAction>[0];
  vi.mocked(onAction).mockImplementation(async callback => {
    click = callback;
    return new PluginListener('notification', 'actionPerformed', 1);
  });
  vi.mocked(isPermissionGranted).mockResolvedValue(false);
  vi.mocked(requestPermission).mockImplementation(async () => {
    vi.mocked(isPermissionGranted).mockResolvedValue(true);
    return 'granted';
  });
  app.mount(root);
  await nextTick();
  expect(invoke).not.toHaveBeenCalled();
  ready.value = true;
  await vi.waitFor(() => expect(isPermissionGranted).toHaveBeenCalled());
  expect(requestPermission).not.toHaveBeenCalled();
  expect(config.lastBitcoinLockRenewalNotificationDay).toBe('');
  expect(invoke).not.toHaveBeenCalled();
  focused.value = true;
  await vi.waitFor(() => expect(requestPermission).toHaveBeenCalledOnce());
  expect(reminder.isOpen).toBe(true);
  await vi.waitFor(() => expect(config.lastBitcoinLockRenewalReminderDay).toBe('2026-12-07'));
  emitter.emit('closeAllOverlays');
  focused.value = false;
  await nextTick();
  expect(invoke).not.toHaveBeenCalled();

  vi.setSystemTime(new Date(2026, 11, 8, 12));
  notices.value = [...notices.value];
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('plugin:notification|notify', {
      options: {
        id: 3,
        title: '₳680.00 in Bitcoin at risk',
        body: '0.01 BTC · Renew by Dec 24, 2026. Review and sign your renewal request.',
        extra: { bitcoinLockUuid: 'notification-lock' },
      },
    }),
  );
  expect(config.lastBitcoinLockRenewalNotificationDay).toBe('2026-12-08');
  app.unmount();
  instanceChecks.delete(Config.prototype.constructor);
  config = reactive(new Config(Promise.resolve(db)));
  await config.load();
  vi.mocked(configStore.getConfig).mockReturnValue(config);
  app = renderer.createApp(component);
  app.mount(root);
  await nextTick();
  await new Promise(resolve => setImmediate(resolve));
  expect(invoke).toHaveBeenCalledTimes(1);
  const open = vi.fn();
  emitter.on('openBitcoinLockRenewalNotice', open);
  onTestFinished(() => emitter.off('openBitcoinLockRenewalNotice', open));
  vi.mocked(getCurrentWindow, { partial: true }).mockReturnValue({
    unminimize: vi.fn(async () => undefined),
    show: vi.fn(async () => undefined),
    setFocus: vi.fn(async () => {
      expect(open).toHaveBeenCalledWith({ uuid: 'notification-lock' });
      focused.value = true;
    }),
  });
  click({
    actionId: 'tap',
    inputValue: null,
    notification: {
      id: 3,
      groupSummary: false,
      data: {},
      attachments: [],
      extra: { bitcoinLockUuid: 'notification-lock' },
    },
  });
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith({ uuid: 'notification-lock' }));
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  expect(config.lastBitcoinLockRenewalReminderDay).toBe('2026-12-07');
  emitter.emit('closeAllOverlays');
  focused.value = false;
  await nextTick();

  vi.setSystemTime(new Date(2026, 11, 9, 12));
  await db.execute(`CREATE TRIGGER reject_notification_day BEFORE INSERT ON Config
    WHEN NEW.key = 'lastBitcoinLockRenewalNotificationDay'
    BEGIN SELECT RAISE(ABORT, 'test notification intent write failed'); END`);
  const saveDay = vi.spyOn(config, 'saveBitcoinLockRenewalNotificationDay');
  notices.value = [...notices.value];
  await vi.waitFor(() => expect(saveDay).toHaveBeenCalled());
  await expect(saveDay.mock.results[0].value).rejects.toThrow('test notification intent write failed');
  expect(config.lastBitcoinLockRenewalNotificationDay).toBe('2026-12-08');
  expect(invoke).toHaveBeenCalledTimes(1);
  await db.execute('DROP TRIGGER reject_notification_day');
  const otherDialog = reserveOverlayZIndex();
  onTestFinished(() => releaseOverlayZIndex(otherDialog));
  focused.value = true;
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  focused.value = false;
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(config.lastBitcoinLockRenewalNotificationDay).toBe('2026-12-09');
  expect(JSON.parse((await db.configTable.fetchAllAsObject()).lastBitcoinLockRenewalNotificationDay!)).toBe(
    '2026-12-09',
  );

  vi.setSystemTime(new Date(2026, 11, 10, 12));
  let finishPermission!: (granted: boolean) => void;
  vi.mocked(isPermissionGranted).mockReturnValueOnce(
    new Promise(resolve => {
      finishPermission = resolve;
    }),
  );
  const reads = vi.mocked(isPermissionGranted).mock.calls.length;
  notices.value = [...notices.value];
  await vi.waitFor(() => expect(isPermissionGranted).toHaveBeenCalledTimes(reads + 1));
  const backgroundAttempt = notifications.mock.results.at(-1)!.value;
  focused.value = true;
  await nextTick();
  finishPermission(true);
  await backgroundAttempt;
  expect(config.lastBitcoinLockRenewalNotificationDay).toBe('2026-12-09');
  expect(invoke).toHaveBeenCalledTimes(2);
  focused.value = false;
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
  expect(config.lastBitcoinLockRenewalNotificationDay).toBe('2026-12-10');

  // Returning during the intent write must leave exactly one reminder channel.
  vi.setSystemTime(new Date(2026, 11, 11, 12));
  let finishWrite!: () => void;
  const writing = new Promise<void>(resolve => {
    finishWrite = resolve;
  });
  const insert = db.configTable.insertOrReplace.bind(db.configTable);
  const intentWrite = vi.spyOn(db.configTable, 'insertOrReplace').mockImplementationOnce(async values => {
    await writing;
    return insert(values);
  });
  releaseOverlayZIndex(otherDialog);
  notices.value = [...notices.value];
  await vi.waitFor(() => expect(intentWrite).toHaveBeenCalled());
  const pendingNotification = notifications.mock.results.at(-1)!.value;
  focused.value = true;
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  finishWrite();
  await pendingNotification;
  await nextTick();
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(reminder.isOpen).toBe(false);
  expect(config.lastBitcoinLockRenewalNotificationDay).toBe('2026-12-11');
  expect(config.lastBitcoinLockRenewalReminderDay).toBe('2026-12-07');
});

it('respects permission denial and checks permission again for a later opportunity', async () => {
  vi.mocked(isPermissionGranted).mockResolvedValue(false);
  vi.mocked(requestPermission).mockResolvedValue('denied');
  const { notifyStabilizerBuyOpportunity } = await import('../lib/SystemNotifications.ts');
  await notifyStabilizerBuyOpportunity(() => buyOpportunity);
  expect(sendNotification).not.toHaveBeenCalled();

  vi.mocked(isPermissionGranted).mockResolvedValue(true);
  await notifyStabilizerBuyOpportunity(() => bidOpportunity);
  expect(sendNotification).toHaveBeenCalledWith({
    id: 2,
    extra: { stabilizerBuyNoticeKey: bidOpportunity.key, expiresAt: undefined },
    title: 'Stabilizer Buy bonus bid at risk',
    body: 'Your 100% bid currently qualifies for an estimated ₳12.00 of ₳40.00 in bonuses. Review your bid in Market Stabilizers before bidding closes.',
  });
});

it('waits for desktop click registration and withholds a notice that expires during the permission prompt', async () => {
  let ready!: (listener: Awaited<ReturnType<typeof onAction>>) => void;
  vi.mocked(onAction).mockReturnValueOnce(
    new Promise(resolve => {
      ready = resolve;
    }),
  );
  vi.mocked(isPermissionGranted).mockResolvedValue(false);
  let finishPermission!: (permission: Awaited<ReturnType<typeof requestPermission>>) => void;
  vi.mocked(requestPermission).mockReturnValueOnce(
    new Promise(resolve => {
      finishPermission = resolve;
    }),
  );
  let isCurrent = true;
  const { notifyStabilizerBuyOpportunity } = await import('../lib/SystemNotifications.ts');
  const pending = notifyStabilizerBuyOpportunity(() => (isCurrent ? buyOpportunity : undefined));
  await vi.waitFor(() => expect(onAction).toHaveBeenCalledOnce());
  expect(requestPermission).not.toHaveBeenCalled();
  expect(sendNotification).not.toHaveBeenCalled();

  ready(new PluginListener('notification', 'actionPerformed', 1));
  await vi.waitFor(() => expect(requestPermission).toHaveBeenCalledOnce());
  isCurrent = false;
  finishPermission('granted');
  await pending;
  expect(sendNotification).not.toHaveBeenCalled();
});
