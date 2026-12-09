import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { SingleFileQueue } from '@argonprotocol/apps-core';
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
  onAction,
  type Options,
} from '@tauri-apps/plugin-notification';
import type { IStabilizerBuyOpportunity } from '../interfaces/IStabilizerBuyPurchase.ts';
import { formatUnits } from 'viem';
import numeral, { createNumeralHelpers } from './numeral.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import dayjs from 'dayjs';
import type { IBitcoinLockExpiryNotice } from './Alerts.ts';
import type { Currency } from './Currency.ts';
import type { Config } from './Config.ts';

let permissionRequest: ReturnType<typeof requestPermission> | undefined;
let notificationListener: ReturnType<typeof onAction> | undefined;

export async function ensureNotificationPermission(canPrompt: () => boolean): Promise<boolean> {
  if (!isTauri()) return false;
  if (await isPermissionGranted()) return true;
  if (globalThis.Notification?.permission === 'denied') return false;
  if (!permissionRequest) {
    if (!canPrompt()) return false;
    permissionRequest = requestPermission().finally(() => {
      permissionRequest = undefined;
    });
  }
  return (await permissionRequest) === 'granted';
}

export async function notifyStabilizerBuyOpportunity(
  getNotice: () => IStabilizerBuyOpportunity | undefined,
): Promise<void> {
  if (!isTauri() || !getNotice()) return;

  await ensureNotificationListener();
  if (!(await ensureNotificationPermission(() => !!getNotice()))) return;

  const opportunity = getNotice();
  if (!opportunity) return;
  const options = {
    id: opportunity.type === 'buy' ? 1 : 2,
    extra: { stabilizerBuyNoticeKey: opportunity.key, expiresAt: opportunity.expiresAt },
  };

  if (opportunity.type === 'buy') {
    const apy = numeral(opportunity.apy).formatIfElse(Math.abs(opportunity.apy) < 10, '0,0.[0]', '0,0');
    const discount = numeral(opportunity.discountPercent).formatIfElse(
      Math.abs(opportunity.discountPercent) < 10,
      '0,0.[0]',
      '0,0',
    );
    const amount = numeral(formatUnits(opportunity.quote.quotedMicrogonsOut, 6)).format('0,0.[00]');

    sendNotification({
      ...options,
      title: 'ARGN is below target',
      body: `${apy}% estimated APY · ${discount}% below target. Estimated purchase: ${amount} ARGN.`,
    });
  } else {
    const bid = opportunity.bid;
    if (!bid) return;
    const funded = numeral(formatUnits(bid.fundingEstimate, 6)).format('0,0.00');
    const fullReward = numeral(formatUnits(bid.requestedReward, 6)).format('0,0.00');

    sendNotification({
      ...options,
      title: 'Stabilizer Buy bonus bid at risk',
      body: `Your ${bid.latestBid}% bid currently qualifies for an estimated ₳${funded} of ₳${fullReward} in bonuses. Review your bid in Market Stabilizers before bidding closes.`,
    });
  }
}

export async function notifyBitcoinLockRenewal(
  getNotice: () => IBitcoinLockExpiryNotice | undefined,
  currency: Currency,
  config: Pick<
    Config,
    | 'lastBitcoinLockRenewalNotificationDay'
    | 'lastBitcoinLockRenewalReminderDay'
    | 'saveBitcoinLockRenewalNotificationDay'
  >,
): Promise<void> {
  if (!isTauri() || !getNotice()) return;
  let day = dayjs().format('YYYY-MM-DD');
  if (config.lastBitcoinLockRenewalNotificationDay === day || config.lastBitcoinLockRenewalReminderDay === day) return;
  await ensureNotificationListener();
  if (!(await ensureNotificationPermission(() => false))) return;
  if (!getNotice()) return;

  day = dayjs().format('YYYY-MM-DD');
  if (config.lastBitcoinLockRenewalNotificationDay === day || config.lastBitcoinLockRenewalReminderDay === day) return;
  // Persist intent before dispatch, as with market alerts; a crash may miss a banner, never repeat it on restart.
  await config.saveBitcoinLockRenewalNotificationDay(day);
  if (dayjs().format('YYYY-MM-DD') !== day) return;
  const notice = getNotice();
  if (!notice) return;

  const { satToBtcNm, satToMoneyNm } = createNumeralHelpers(currency);
  const bitcoin = satToBtcNm(notice.lock.fundedSatoshis).format('0,0.[00000000]');
  let body = `${bitcoin} BTC · Renew by ${dayjs(notice.actionDueAt).format('MMM D, YYYY')}. Review and sign your renewal request.`;
  if (notice.actionDueAt <= Date.now()) body = `${bitcoin} BTC · Renewal deadline passed. Review your locked Bitcoin.`;
  const options: Options = {
    id: 3,
    title: `${currency.symbol}${satToMoneyNm(notice.lock.fundedSatoshis).format('0,0.00')} in Bitcoin at risk`,
    body,
    extra: { bitcoinLockUuid: notice.lock.uuid },
  };
  // The plugin's JS wrapper returns void. Await native dispatch preparation so immediate failures are reported.
  await invoke<void>('plugin:notification|notify', { options });
}

const badgeUpdates = new SingleFileQueue();

/** One app-wide publisher prevents asynchronous counts from overwriting a newer badge. */
export async function updateAppBadge(count: number): Promise<void> {
  if (!isTauri()) return;
  await badgeUpdates.add(() => getCurrentWindow().setBadgeCount(count || undefined)).promise;
}

async function ensureNotificationListener(): Promise<void> {
  // Desktop click payloads are tracked only when a listener exists before delivery.
  if (!notificationListener) {
    const listener = onAction(event => {
      const extra = event.notification?.extra;
      const key = extra?.stabilizerBuyNoticeKey;
      const uuid = extra?.bitcoinLockUuid;
      const expiresAt = extra?.expiresAt;
      if (event.actionId !== 'tap') return;
      if (typeof key !== 'string' && typeof uuid !== 'string') return;
      if (expiresAt !== undefined && typeof expiresAt !== 'number') return;

      void (async () => {
        if (typeof uuid === 'string') basicEmitter.emit('openBitcoinLockRenewalNotice', { uuid });
        const window = getCurrentWindow();
        await window.unminimize();
        await window.show();
        await window.setFocus();
        if (typeof uuid !== 'string' && typeof key === 'string') {
          basicEmitter.emit('openStabilizerBuyNotice', { key, expiresAt });
        }
      })().catch(error => console.warn('[Notifications] Unable to open the notice', error));
    });
    notificationListener = listener;
    void listener.catch(() => {
      if (notificationListener === listener) notificationListener = undefined;
    });
  }
  await notificationListener;
}
