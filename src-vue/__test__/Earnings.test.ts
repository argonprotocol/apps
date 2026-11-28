import { expect, it, vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { computed, reactive } from 'vue';
import { emptyCollectAmounts } from '@argonprotocol/apps-core';
import type { IArgonAccountSnapshot } from '../lib/WalletsForArgon.ts';
import { getCollectAlertNotice } from '../lib/Alerts.ts';
import { useEarnings } from '../stores/earnings.ts';

const sources = vi.hoisted(() => ({
  financials: { accountSnapshot: undefined as IArgonAccountSnapshot | undefined },
  miningSeats: { financialArgonotPrices: new Map<number, bigint>() },
  frames: { currentFrameId: 3 },
  currency: { microgonsPer: { ARGNOT: 9_000_000n } },
}));

vi.mock('../stores/financials.ts', () => ({ useFinancials: () => sources.financials }));
vi.mock('../stores/myMiningSeats.ts', () => ({ getMyMiningSeats: () => sources.miningSeats }));
vi.mock('../stores/mainchain.ts', () => ({ getMiningFrames: () => sources.frames }));
vi.mock('../stores/currency.ts', () => ({ getCurrency: () => sources.currency }));
vi.mock('../stores/transactions.ts', () => ({ getTransactionTracker: () => ({ data: { txInfos: [] } }) }));
vi.mock('../stores/vaults.ts', () => ({ getMyVault: () => undefined }));
vi.mock('../stores/wallets.ts', () => ({ getWalletsForArgon: () => undefined }));
vi.mock('../stores/server.ts', () => ({ getServerApiClient: () => undefined }));
vi.mock('../lib/EarningsCollect.ts', () => ({
  EarningsCollect: class {
    public async load() {}
  },
}));

it('keeps the combined collection value at the previous frame price until the next frame', () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  sources.frames = reactive(sources.frames);
  sources.miningSeats = reactive(sources.miningSeats);
  sources.miningSeats.financialArgonotPrices = new Map([
    [2, 2_000_000n],
    [3, 4_000_000n],
  ]);
  sources.financials.accountSnapshot = {
    accounts: [
      {
        earnings: {
          available: { ...emptyCollectAmounts(), bondEarnings: 8n, miningMicronots: 10n },
          collected: emptyCollectAmounts(),
          hasPoolPositions: false,
          earningsStartFrame: 1,
          hasMoreIndexedEarnings: false,
          canSettlePoolEarnings: false,
        },
      },
    ],
  } as IArgonAccountSnapshot;

  try {
    const earnings = useEarnings();
    const notice = computed(() =>
      getCollectAlertNotice({
        vault: null,
        earnings,
        argonotPriceMicrogons: earnings.argonotPriceMicrogons,
        isCollecting: false,
      }),
    );
    expect(notice.value?.earningsValueMicrogons).toBe(28n);

    sources.currency.microgonsPer.ARGNOT = 99_000_000n;
    sources.miningSeats.financialArgonotPrices.set(3, 5_000_000n);
    expect(notice.value?.earningsValueMicrogons).toBe(28n);

    sources.frames.currentFrameId = 4;
    expect(notice.value?.earningsValueMicrogons).toBe(58n);

    sources.miningSeats.financialArgonotPrices.delete(3);
    expect(notice.value?.earningsValueMicrogons).toBe(28n);
    sources.miningSeats.financialArgonotPrices.set(4, 7_000_000n);
    expect(notice.value?.earningsValueMicrogons).toBe(28n);
    sources.miningSeats.financialArgonotPrices.set(3, 6_000_000n);
    expect(notice.value?.earningsValueMicrogons).toBe(68n);

    sources.miningSeats.financialArgonotPrices.clear();
    expect(notice.value?.earningsValueMicrogons).toBeUndefined();
    expect(earnings.hasEarnings).toBe(true);
  } finally {
    disposePinia(pinia);
  }
});
