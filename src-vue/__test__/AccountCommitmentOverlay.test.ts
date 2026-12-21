// @vitest-environment vue-client
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { h, nextTick, reactive, ref, shallowReactive, type Slots } from 'vue';
import {
  BondLot,
  commitmentRewardShareParts,
  emptyCollectAmounts,
  MiningFrames,
  NetworkConfig,
  summarizeAccountCommitment,
  type AccountCommitmentReady,
  type MainchainClients,
} from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import AccountCommitmentOverlay from '../overlays/AccountCommitmentOverlay.vue';
import type { useEarnings } from '../stores/earnings.ts';
import type { useFinancials } from '../stores/financials.ts';
import type { IArgonAccountBalance } from '../lib/WalletsForArgon.ts';
import type { Config } from '../lib/Config.ts';
import { createVueTestRenderer, renderedText } from './helpers/vueRenderer.ts';
import { createFinancialPosition } from '../interfaces/IFinancialPosition.ts';
import { reduceFinancialPositions } from '../lib/financials/index.ts';

const sources = vi.hoisted(() => ({
  earnings: undefined as unknown as Pick<
    ReturnType<typeof useEarnings>,
    'commitmentSnapshots' | 'observation' | 'argonotPriceMicrogons' | 'collectionHistory'
  > & { accounts: Pick<IArgonAccountBalance, 'address' | 'earnings'>[] },
  financials: undefined as unknown as Pick<ReturnType<typeof useFinancials>, 'financialPositionAggregate'>,
  miningFrames: undefined as unknown as MiningFrames,
  windowEvents: new EventTarget(),
}));

vi.mock('../stores/earnings.ts', () => ({ useEarnings: () => sources.earnings }));
vi.mock('../stores/financials.ts', () => ({ useFinancials: () => sources.financials }));
vi.mock('../stores/argonBonds.ts', () => ({ getArgonBonds: () => ({ miningFrames: sources.miningFrames }) }));
vi.mock('../stores/config.ts', () => ({ getConfig: () => ({ returnMetric: 'RTD' }) }));
vi.mock('../stores/transactions.ts', () => ({ getTransactionTracker: () => ({ data: { txInfos: [] } }) }));
vi.mock('../stores/currency.ts', async () => {
  const { Currency, UnitOfMeasurement } = await import('../lib/Currency.ts');
  const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients, {} as Config);
  currency.setKey(UnitOfMeasurement.ARGN, false);
  return { getCurrency: () => currency };
});
vi.mock('@vueuse/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@vueuse/core')>();
  return {
    ...actual,
    useElementSize: () => ({ width: ref(640), height: ref(192) }),
    useEventListener: (event: string, listener: EventListener, options?: AddEventListenerOptions) =>
      actual.useEventListener(sources.windowEvents, event, listener, options),
  };
});
vi.mock('../overlays/OverlayBase.vue', () => ({
  default: {
    inheritAttrs: false,
    setup:
      (_props: unknown, { slots }: { slots: Slots }) =>
      () =>
        h('dialog', slots.default?.()),
  },
}));
vi.mock('../components/Tooltip.vue', () => ({
  default: {
    inheritAttrs: false,
    setup:
      (_props: unknown, { slots }: { slots: Slots }) =>
      () =>
        slots.default?.(),
  },
}));
vi.mock('../assets/num-arrow.svg?component', () => ({ default: { render: () => h('svg') } }));
vi.mock('reka-ui', () => {
  const slider = {
    inheritAttrs: false,
    setup:
      (_props: unknown, { slots, attrs }: { slots: Slots; attrs: Record<string, unknown> }) =>
      () =>
        h('div', attrs, slots.default?.()),
  };
  return { SliderRoot: slider, SliderRange: slider, SliderThumb: slider, SliderTrack: slider };
});

const enrollment: AccountCommitmentReady = {
  status: 'ready',
  account: 'synthetic-commitment',
  defaultAccount: 'synthetic-commitment',
  frameId: 50,
  hasEnrolled: false,
  currentTerms: null,
  rewardShareParts: 10_000,
  baseRewardShareParts: 10_000,
  circulationAtFrameStart: 2_000_000_000n * 1_000_000n,
  programExitCirculation: 1_000_000_000_000n * 1_000_000n,
  maxNoticeFrames: 365,
  netExternalInvestmentInMicrogons: 500_000_000n,
  reservedWithdrawableValueInMicrogons: 0n,
  notices: [],
  held: { Argon: { total: 0n, eligible: 0n }, Argonot: { total: 0n, eligible: 0n } },
};

beforeEach(() => {
  // InputNumber remains real; only its native document and the chart viewport are substituted.
  vi.stubGlobal('document', new EventTarget());
  NetworkConfig.setNetwork('dev-docker');
  sources.miningFrames = new MiningFrames({ events: { on: () => () => undefined } } as unknown as MainchainClients);
  sources.financials = shallowReactive({ financialPositionAggregate: reduceFinancialPositions([]) });
  const amounts = { ...emptyCollectAmounts(), bondEarnings: 100_000_000n, miningMicronots: 4_000_000n };
  sources.earnings = reactive({
    accounts: [
      {
        address: enrollment.account,
        earnings: {
          account: enrollment.account,
          available: amounts,
          collected: emptyCollectAmounts(),
          earningsStartFrame: 1,
          hasMoreIndexedEarnings: false,
          hasPoolPositions: true,
          canSettlePoolEarnings: true,
          collectionEstimateBasis: {
            settledGross: amounts,
            withheldToDate: emptyCollectAmounts(),
            pendingBidCostRecovery: emptyCollectAmounts(),
            partialReasons: ['pending-pool-settlement'],
          },
        },
      },
    ],
    commitmentSnapshots: new Map([[enrollment.account, enrollment]]),
    observation: { blockNumber: 100, observedAt: new Date('2026-01-01T00:00:00Z') },
    argonotPriceMicrogons: undefined,
    collectionHistory: [],
  });
});

it('keeps typed circulation and notice independent, preserves enrollment amounts, and extends the dotted curve', async () => {
  const { root, continued } = await mountOverlay({
    initialSelection: {
      terms: { noticeFrames: 137, exitCirculation: 334_000_000_000n * 1_000_000n },
      withdrawableArgons: 7_000_000n,
      withdrawableArgonots: 2_000_000n,
    },
  });
  const circulation = find(
    root,
    node => node.props['aria-labelledby'] === 'commitment-circulation-label' && node.props.role === 'spinbutton',
  );
  const notice = find(
    root,
    node => node.props['aria-labelledby'] === 'commitment-notice-label' && node.props.role === 'spinbutton',
  );
  expect(text(root)).toContain(
    "When network circulation reaches 334B ARGN. To withdraw sooner, give 137 days' notice.",
  );

  await typeNumber(circulation, '1T');
  expect(notice.props['aria-valuenow']).toBe(137);
  await typeNumber(notice, '30');
  expect(circulation.props['aria-valuenow']).toBe(1_000);
  expect(text(root)).toContain('₳8.40');
  expect(text(root)).toContain('0.34 ARGNOT');
  expect(text(root)).toContain('of eligible earnings');
  expect(text(root)).not.toContain('eligible earnings paid');
  expect(text(root)).toContain('Some rewards are still pending settlement.');
  expect(text(root)).not.toContain('Current commitment');

  const collection = find(root, node => node.type === 'dd' && node.props['aria-live'] === 'polite');
  expect(
    descendants(collection)
      .filter(node => node.type === 's')
      .map(text),
  ).toEqual(['₳100.00', '4.00']);
  await typeNumber(notice, '365');
  expect(descendants(collection).filter(node => node.type === 's')).toEqual([]);
  expect(text(collection)).toMatch(/Actual collection:\s*₳100\.00/);
  expect(text(collection)).toMatch(/Actual collection:\s*4\.00 ARGNOT/);
  await typeNumber(notice, '30');
  expect(
    descendants(collection)
      .filter(node => node.type === 's')
      .map(text),
  ).toEqual(['₳100.00', '4.00']);

  const chart = find(root, node => node.type === 'svg' && node.props.role === 'img');
  const dotted = find(chart, node => node.type === 'path' && node.props['stroke-dasharray'] !== undefined);
  const nib = find(chart, node => node.props['data-commitment-nib'] !== undefined);
  const points = [...String(dotted.props.d).matchAll(/[ML] ([\d.e+-]+) ([\d.e+-]+)/g)].map(match => [
    Number(match[1]),
    Number(match[2]),
  ]);
  expect(points[0]).toEqual([nib.props.cx, nib.props.cy]);
  expect(points.at(-1)).toEqual([628, 12]);
  expect(Number(nib.props.cy)).toBeCloseTo(156 - 144 * 0.084027);
  expect(text(chart)).toContain('0%');
  expect(text(chart)).toContain('100%');

  expect(descendants(root).some(node => node.type === 'button' && text(node).includes('details'))).toBe(false);
  expect(descendants(root).some(node => node.props.id === 'commitment-details')).toBe(false);
  click(root, 'Save Commitment');
  expect(continued).toHaveBeenCalledWith({
    terms: { noticeFrames: 30, exitCirculation: enrollment.programExitCirculation },
    withdrawableArgons: 7_000_000n,
    withdrawableArgonots: 2_000_000n,
  });
});

it('drags either axis without changing the other term and releases capture on window cancellation', async () => {
  const { root, continued } = await mountOverlay({
    initialSelection: {
      terms: { noticeFrames: 200, exitCirculation: 500_000_000_000n * 1_000_000n },
      withdrawableArgons: 0n,
      withdrawableArgonots: 0n,
    },
  });
  const chart = find(root, node => node.type === 'svg' && node.props.role === 'img');
  const nib = find(chart, node => node.props['data-commitment-nib'] !== undefined);
  const captured = new Set<number>();
  const svg = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 192 }),
    setPointerCapture: (id: number) => captured.add(id),
    hasPointerCapture: (id: number) => captured.has(id),
    releasePointerCapture: (id: number) => captured.delete(id),
  };
  const pointer = (type: string, x: number, y: number, curve = false) => ({
    type,
    clientX: x,
    clientY: y,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    currentTarget: svg,
    target: { hasAttribute: (name: string) => name === (curve ? 'data-commitment-curve' : 'data-commitment-nib') },
    preventDefault() {},
  });
  const x = Number(nib.props.cx);
  const y = Number(nib.props.cy);
  (chart.props.onPointerdown as (event: unknown) => void)(pointer('pointerdown', x, y));
  (chart.props.onPointermove as (event: unknown) => void)(pointer('pointermove', x + (588 * 50) / 335, y));
  await nextTick();
  click(root, 'Save Commitment');
  expect(continued.mock.lastCall?.[0].terms).toEqual({
    noticeFrames: 250,
    exitCirculation: 500_000_000_000n * 1_000_000n,
  });
  expect(captured.size).toBe(0);

  // Grab the curve itself. Vertical movement changes its strength while notice stays at 250 days.
  (chart.props.onPointerdown as (event: unknown) => void)(pointer('pointerdown', 628, 88, true));
  (chart.props.onPointermove as (event: unknown) => void)(pointer('pointermove', 628, 108, true));
  await nextTick();
  const cancellation = Object.assign(new Event('pointercancel'), { pointerId: 1 });
  sources.windowEvents.dispatchEvent(cancellation);
  expect(captured.size).toBe(0);
  const selectionBeforeCancel = { x: nib.props.cx, y: nib.props.cy };
  (chart.props.onPointermove as (event: unknown) => void)(pointer('pointermove', 200, 20));
  await nextTick();
  expect({ x: nib.props.cx, y: nib.props.cy }).toEqual(selectionBeforeCancel);
  click(root, 'Save Commitment');
  const selected = continued.mock.lastCall![0].terms;
  expect(selected.noticeFrames).toBe(250);
  // At 365 days, moving down 20/144 of the chart changes 50.1% to 36.2111%.
  // The nearest whole-billion circulation target is 361B, independently of the selected notice.
  expect(selected.exitCirculation).toBe(361_000_000_000n * 1_000_000n);
  const share = commitmentRewardShareParts({ ...enrollment, terms: selected });
  expect(Number(nib.props.cy)).toBeCloseTo(156 - (144 * share) / 1_000_000);
});

it('shows the effective collection and delayed reduction alongside the requested release terms', async () => {
  const { root, submitted } = await mountOverlay({
    snapshot: {
      ...enrollment,
      hasEnrolled: true,
      currentTerms: { noticeFrames: 365, exitCirculation: enrollment.programExitCirculation },
      rewardShareParts: 1_000_000,
    },
    fromCollect: false,
    initialSelection: {
      terms: { noticeFrames: 30, exitCirculation: enrollment.programExitCirculation },
      withdrawableArgons: 7_000_000n,
      withdrawableArgonots: 2_000_000n,
    },
  });
  expect(text(root)).toContain("To withdraw sooner, give 30 days' notice.");
  expect(text(root)).toContain('Reduced terms take effect in 335 days.');
  expect(text(root)).toContain("Today's collection uses the effective commitment.");
  expect(text(root)).toContain('₳100.00');
  expect(text(root)).toContain('4.00 ARGNOT');
  expect(text(root)).toContain('100% of eligible earnings');
  expect(text(root)).toContain('Your estimated earnings share then is 8.4%');
  const collection = find(root, node => node.type === 'dd' && node.props['aria-live'] === 'polite');
  expect(descendants(collection).filter(node => node.type === 's')).toEqual([]);
  click(root, 'Save Commitment');
  expect(submitted).toHaveBeenCalledWith({
    terms: { noticeFrames: 30, exitCirculation: enrollment.programExitCirculation },
    withdrawableArgons: 0n,
    withdrawableArgonots: 0n,
  });
});

it('preserves a fractional circulation target when reopening a replacement still serving notice', async () => {
  const requestedTerms = { noticeFrames: 137, exitCirculation: 334_500_000_000n * 1_000_000n };
  const snapshot = summarizeAccountCommitment({
    ...enrollment,
    frameId: 400,
    notices: [],
    record: {
      hasEnrolled: true,
      commitment: {
        initial: { noticeFrames: 365, exitCirculation: enrollment.programExitCirculation },
        changedAtFrame: 115,
        change: { type: 'Replace', value: requestedTerms },
      },
      transferInValueInMicrogons: enrollment.netExternalInvestmentInMicrogons,
      transferOutValueInMicrogons: 0n,
      reservedWithdrawableValueInMicrogons: 0n,
      forfeitedEarningsInMicrogons: 0n,
      investmentHistoryBackfilledToBlock: 0,
    },
  });
  const { root, continued } = await mountOverlay({
    snapshot,
  });
  expect(text(root)).toContain(
    "When network circulation reaches 334.5B ARGN. To withdraw sooner, give 137 days' notice.",
  );
  expect(text(root)).toContain('Reduced terms take effect in 80 days.');
  click(root, 'Save Commitment');
  expect(continued).toHaveBeenCalledWith({ terms: requestedTerms, withdrawableArgons: 0n, withdrawableArgonots: 0n });
});

it('previews a single 0-90 day slider and submits zero days as an opt-out', async () => {
  const snapshot = {
    ...enrollment,
    treasuryFullRewardNoticeFrames: 90,
    baseRewardShareParts: 500_000,
    rewardShareParts: 500_000,
  };
  const { root, continued } = await mountOverlay({ snapshot });
  expect(text(root)).not.toContain('Hold until network circulation');
  expect(text(root)).not.toContain('Compare commitment options');
  const slider = find(root, node => node.props.min === 0 && node.props.max === 90);
  (slider.props['onUpdate:modelValue'] as (value: number[]) => void)([0]);
  await nextTick();
  expect(text(root)).toContain('50%');
  click(root, 'Save Commitment');
  expect(continued).toHaveBeenCalledWith({ terms: null, withdrawableArgons: 0n, withdrawableArgonots: 0n });
});

it('keeps a reduced ARGNOT-only payout visible when it rounds down to zero', async () => {
  const earnings = sources.earnings.accounts[0].earnings!;
  const amounts = { ...emptyCollectAmounts(), miningMicronots: 1n };
  earnings.available = amounts;
  earnings.collectionEstimateBasis.settledGross = amounts;
  const { root } = await mountOverlay({
    initialSelection: {
      terms: { noticeFrames: 30, exitCirculation: enrollment.programExitCirculation },
      withdrawableArgons: 0n,
      withdrawableArgonots: 0n,
    },
  });
  const collection = find(root, node => node.type === 'dd' && node.props['aria-live'] === 'polite');
  expect(
    descendants(collection)
      .filter(node => node.type === 's')
      .map(text),
  ).toEqual(['0.000001']);
  expect(text(collection)).toMatch(/Actual collection:\s*₳0\.00(?![\d.])/);
  expect(text(collection)).toMatch(/Actual collection:\s*0\.00 ARGNOT/);
});

it.each([
  { amount: 12_345_678n, noticeFrames: 365, expected: '12.35', crossedOut: [] },
  { amount: 1_234_567_890n, noticeFrames: 365, expected: '1,234.57', crossedOut: [] },
  { amount: 10_000n, noticeFrames: 365, expected: '0.01', crossedOut: [] },
  { amount: 9_999n, noticeFrames: 365, expected: '0.009999', crossedOut: [] },
  { amount: 1_234n, noticeFrames: 365, expected: '0.001234', crossedOut: [] },
  { amount: 1_200n, noticeFrames: 365, expected: '0.0012', crossedOut: [] },
  { amount: 1n, noticeFrames: 365, expected: '0.000001', crossedOut: [] },
  { amount: 10_000n, noticeFrames: 30, expected: '0.00084', crossedOut: ['₳0.01', '0.01'] },
])(
  'formats $amount native units with $noticeFrames days of notice',
  async ({ amount, noticeFrames, expected, crossedOut }) => {
    const earnings = sources.earnings.accounts[0].earnings!;
    const amounts = { ...emptyCollectAmounts(), bondEarnings: amount, miningMicronots: amount };
    earnings.available = amounts;
    earnings.collectionEstimateBasis.settledGross = amounts;
    const { root } = await mountOverlay({
      initialSelection: {
        terms: { noticeFrames, exitCirculation: enrollment.programExitCirculation },
        withdrawableArgons: 0n,
        withdrawableArgonots: 0n,
      },
    });
    const collection = find(root, node => node.type === 'dd' && node.props['aria-live'] === 'polite');
    const actualAmounts = descendants(collection)
      .filter(node => node.props.class === 'sr-only' && text(node) === 'Actual collection:')
      .map(node => text(node.parent!).replace('Actual collection:', '').trim());
    expect(actualAmounts).toEqual([`₳${expected}`, `${expected} ARGNOT`]);
    expect(
      descendants(collection)
        .filter(node => node.type === 's')
        .map(text),
    ).toEqual(crossedOut);
  },
);

it.each(['mainnet', 'dev-docker'] as const)('updates collection APY from actual payouts on %s', async network => {
  NetworkConfig.setNetwork(network);
  setupCollectionReturnCapital();
  const { root } = await mountOverlay({ snapshot: { ...enrollment, frameId: 74 } });
  const apy = findApy(root);
  // A 10% collection over 73 financial days annualizes as (1.1 ** 5 - 1) * 100.
  expect(text(apy)).toMatch(/Actual collection APY:\s*61\.1%$/);
  expect(descendants(apy).filter(node => node.type === 's')).toEqual([]);
  const notice = find(
    root,
    node => node.props.role === 'spinbutton' && node.props['aria-labelledby'] === 'commitment-notice-label',
  );
  await typeNumber(notice, '30');
  // The collectible 8.4027 ARGN on 1,000 ARGN capital compounds to 4.27%, not a scaled portfolio APY.
  expect(text(apy)).toMatch(/Actual collection APY:\s*4\.27%$/);
  expect(
    descendants(apy)
      .filter(node => node.type === 's')
      .map(text),
  ).toEqual(['61.1%']);
  const circulation = find(
    root,
    node => node.props.role === 'spinbutton' && node.props['aria-labelledby'] === 'commitment-circulation-label',
  );
  await typeNumber(circulation, '500B');
  expect(text(apy)).toMatch(/Actual collection APY:\s*2\.17%$/);
  expect(
    descendants(apy)
      .filter(node => node.type === 's')
      .map(text),
  ).toEqual(['61.1%']);
  await typeNumber(circulation, '1T');
  await typeNumber(notice, '365');
  expect(text(apy)).toMatch(/Actual collection APY:\s*61\.1%$/);
  expect(descendants(apy).filter(node => node.type === 's')).toEqual([]);
});

it('uses the effective collection APY while a requested reduction serves notice', async () => {
  setupCollectionReturnCapital();
  const { root } = await mountOverlay({
    snapshot: {
      ...enrollment,
      frameId: 74,
      hasEnrolled: true,
      currentTerms: { noticeFrames: 365, exitCirculation: enrollment.programExitCirculation },
      rewardShareParts: 1_000_000,
    },
    initialSelection: {
      terms: { noticeFrames: 30, exitCirculation: enrollment.programExitCirculation },
      withdrawableArgons: 0n,
      withdrawableArgonots: 0n,
    },
  });
  expect(text(root)).toContain('Reduced terms take effect in 335 days.');
  const apy = findApy(root);
  expect(text(apy)).toMatch(/Actual collection APY:\s*61\.1%$/);
  expect(descendants(apy).filter(node => node.type === 's')).toEqual([]);
});

it('fills an unavailable APY when the financial snapshot publishes its capital history', async () => {
  const { root } = await mountOverlay({ snapshot: { ...enrollment, frameId: 74 } });
  const apy = findApy(root);
  expect(text(apy)).toMatch(/Actual collection APY:\s*--$/);
  expect(descendants(apy).filter(node => node.type === 's')).toEqual([]);
  setupCollectionReturnCapital();
  await nextTick();
  expect(text(apy)).toMatch(/Actual collection APY:\s*61\.1%$/);
});

it('identifies partial APY when an ARGNOT payout has no valuation', async () => {
  setupCollectionReturnCapital();
  sources.earnings.accounts[0].earnings!.available.miningMicronots = 4_000_000n;
  const { root } = await mountOverlay({ snapshot: { ...enrollment, frameId: 74 } });
  const apy = findApy(root);
  expect(text(apy)).toMatch(/Actual collection APY:\s*61\.1%$/);
  expect(find(apy, node => node.props.title === 'Based on available return history.').type).toBe('span');
  const notice = find(
    root,
    node => node.props.role === 'spinbutton' && node.props['aria-labelledby'] === 'commitment-notice-label',
  );
  await typeNumber(notice, '30');
  expect(
    descendants(apy)
      .filter(node => node.props.title === 'Based on available return history.')
      .map(text),
  ).toEqual(['61.1%', '4.27%']);
});

function setupCollectionReturnCapital(): void {
  const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
  const startedAt = new Date('2026-01-01T00:00:00Z');
  const date = (frame: number) => new Date(startedAt.getTime() + frame * dayMillis);
  sources.miningFrames.currentFrameId = 74;
  sources.miningFrames.framesById = Object.fromEntries(
    [0, 1, 74].map(frameId => [
      frameId,
      {
        frameId,
        dateStart: date(frameId),
        frameStartTick: date(frameId).getTime() / NetworkConfig.tickMillis,
        firstBlockNumber: frameId * 100,
        firstBlockHash: `0x${String(frameId).padStart(64, '0')}`,
        firstBlockTick: date(frameId).getTime() / NetworkConfig.tickMillis,
        firstBlockSpecVersion: 162,
      },
    ]),
  );
  const earnings = sources.earnings.accounts[0].earnings!;
  const previous = { ...emptyCollectAmounts(), bondEarnings: 1_000_000n };
  const amounts = { ...emptyCollectAmounts(), bondEarnings: 100_000_000n };
  Object.assign(earnings, {
    available: amounts,
    collected: previous,
    earningsStartFrame: 0,
    hasPoolPositions: false,
    canSettlePoolEarnings: false,
    collectionEstimateBasis: {
      settledGross: amounts,
      withheldToDate: emptyCollectAmounts(),
      pendingBidCostRecovery: emptyCollectAmounts(),
      partialReasons: [],
    },
  });
  const observation = { blockNumber: 7405, observedAt: new Date(date(74).getTime() + dayMillis / 2) };
  Object.assign(sources.earnings, {
    observation,
    collectionHistory: [
      {
        account: enrollment.account,
        recipient: enrollment.account,
        blockNumber: 100,
        blockHash: `0x${'01'.repeat(32)}`,
        frameId: 1,
        blockTime: date(1),
        extrinsicIndex: 0,
        collectionIndex: 0,
        eventIndex: 1,
        amounts: previous,
      },
    ],
  });
  const lot = new BondLot(
    1,
    {
      owner: enrollment.account,
      program: {
        type: 'Vault',
        value: { vaultId: 7, sharingPercent: new BigNumber(0), bonusPercent: new BigNumber(0) },
      },
      bonds: 1_000,
      createdFrameId: 0,
      participatedFrames: 74,
      lastFrameEarningsFrameId: 73,
      lastFrameEarnings: 0n,
      cumulativeEarnings: 1_000_000n,
      lockedFrameTerms: null,
      releaseFrameId: null,
      releaseReason: null,
      isFlexible: false,
    },
    enrollment.account,
  );
  lot.earningsDestination = 'Collect';
  const basis = 1_000_000_000n;
  const position = createFinancialPosition(
    'bond',
    {
      id: 'synthetic-collection-bond',
      label: 'Synthetic collection bond',
      lifecycle: 'active',
      startedAt,
      bondLot: lot,
      nativeAsset: lot.nativeAsset,
      nativePrincipal: basis,
      returnIsComplete: true,
      capitalFlows: [{ amount: basis, occurredAt: startedAt }],
    },
    { currentValue: basis, investedCost: basis, paidIncome: 1_000_000n, settledPrincipalValue: 0n },
  );
  Object.assign(sources.financials, {
    financialPositionAggregate: reduceFinancialPositions([
      { group: 'bonds', state: 'ready', positions: [position], observation },
    ]),
  });
}

async function mountOverlay(overrides: Partial<InstanceType<typeof AccountCommitmentOverlay>['$props']> = {}) {
  const { root, renderer } = createVueTestRenderer();
  const continued = vi.fn();
  const submitted = vi.fn();
  const props = reactive({
    snapshot: enrollment,
    freeBalance: { availableMicrogons: 20_000_000n, availableMicronots: 10_000_000n },
    ...overrides,
  });
  const app = renderer.createApp({
    render: () => h(AccountCommitmentOverlay, { ...props, onContinueToCollect: continued, onSubmit: submitted }),
  });
  onTestFinished(() => {
    app.unmount();
    vi.unstubAllGlobals();
  });
  app.mount(root);
  await nextTick();
  return { root, continued, submitted };
}

type TestNode = ReturnType<typeof createVueTestRenderer>['root'];

function find(node: TestNode, predicate: (node: TestNode) => boolean): TestNode {
  const match = [node, ...descendants(node)].find(predicate);
  if (!match) throw new Error('Rendered control was not found');
  return match;
}

function findApy(root: TestNode): TestNode {
  const label = find(root, node => node.type === 'dt' && text(node) === 'APY Returns');
  return find(label.parent!, node => node.type === 'dd');
}

function descendants(node: TestNode): TestNode[] {
  return node.children.flatMap(child => [child, ...descendants(child)]);
}

function text(node: TestNode): string {
  return renderedText(node).replace(/\s+/g, ' ').trim();
}

function click(root: TestNode, label: string): void {
  const button = find(root, node => node.type === 'button' && text(node) === label);
  (button.props.onClick as () => void)();
}

async function typeNumber(node: TestNode, value: string): Promise<void> {
  Object.assign(node, { textContent: value });
  (node.props.onInput as () => void)();
  await nextTick();
}
