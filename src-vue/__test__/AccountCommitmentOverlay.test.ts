// @vitest-environment vue-client
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { h, nextTick, reactive, ref, type Slots } from 'vue';
import {
  commitmentRewardShareParts,
  emptyCollectAmounts,
  summarizeAccountCommitment,
  type AccountCommitmentReady,
  type MainchainClients,
} from '@argonprotocol/apps-core';
import AccountCommitmentOverlay from '../overlays/AccountCommitmentOverlay.vue';
import type { useEarnings } from '../stores/earnings.ts';
import type { IArgonAccountBalance } from '../lib/WalletsForArgon.ts';
import type { Config } from '../lib/Config.ts';
import { createVueTestRenderer, renderedText } from './helpers/vueRenderer.ts';

const sources = vi.hoisted(() => ({
  earnings: undefined as unknown as Pick<
    ReturnType<typeof useEarnings>,
    'commitmentSnapshots' | 'observation' | 'argonotPriceMicrogons'
  > & { accounts: Pick<IArgonAccountBalance, 'address' | 'earnings'>[] },
  windowEvents: new EventTarget(),
}));

vi.mock('../stores/earnings.ts', () => ({ useEarnings: () => sources.earnings }));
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
      (_props: unknown, { slots }: { slots: Slots }) =>
      () =>
        h('div', slots.default?.()),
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
  const amounts = { ...emptyCollectAmounts(), bondEarnings: 100_000_000n, miningMicronots: 4_000_000n };
  sources.earnings = {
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
  };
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
  expect(text(root)).toContain('₳8.4027');
  expect(text(root)).toContain('0.336108 ARGNOT');
  expect(text(root)).toContain('of eligible earnings');
  expect(text(root)).not.toContain('eligible earnings paid');
  expect(text(root)).toContain('Some rewards are still pending settlement.');
  expect(text(root)).not.toContain('Current commitment');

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

  click(root, 'View details');
  await nextTick();
  expect(text(root)).toContain('Current commitment');
  expect(text(root)).toContain('Selected commitment');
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
  expect(text(root)).toContain('₳100');
  expect(text(root)).toContain('4 ARGNOT');
  expect(text(root)).toContain('100% of eligible earnings');
  expect(text(root)).toContain('Your estimated earnings share then is 8.4%');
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
