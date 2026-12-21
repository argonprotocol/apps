import { userEvent, within } from 'storybook/test';
import type { Meta, StoryObj } from '@storybook/vue3-vite';
import {
  createBitcoinRelease,
  createExternalBitcoinLock,
  setupBitcoinOverlayScenario,
  type BitcoinOverlayScenario,
} from '../../scenarios/setupBitcoinOverlayScenario.ts';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../../../src-vue/interfaces/IBitcoinLockRecord.ts';
import { BitcoinReleaseStatus } from '../../../src-vue/interfaces/IBitcoinReleaseRecord.ts';
import type { IExternalBitcoinLock } from '../../../src-vue/lib/MyVault.ts';
import BitcoinLockDetailOverlay from '../../../src-vue/overlays/BitcoinLockDetailOverlay.vue';
import { setPendingBitcoinRenewal } from '../../scenarios/createBitcoinRenewalNotices.ts';

let scenario: BitcoinOverlayScenario;
let displayLock: IBitcoinLockRecord | IExternalBitcoinLock;

const meta = {
  title: 'Bitcoin/Lock details',
  afterEach: () => {
    document.querySelectorAll('[role="dialog"], [role="menu"]').forEach(element => element.setAttribute('inert', ''));
  },
  render: () => ({
    components: { BitcoinLockDetailOverlay },
    setup() {
      return { displayLock };
    },
    template: `
      <div class="fixed top-2 right-3 z-[10000] rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-sm">
        Fixed state preview
      </div>
      <BitcoinLockDetailOverlay :lock="displayLock" />
    `,
  }),
} satisfies Meta<typeof BitcoinLockDetailOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const LocalLock: Story = {
  beforeEach: () => {
    scenario = setupBitcoinOverlayScenario();
    displayLock = scenario.lock;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Bitcoin lock options' }));
  },
};

export const ExternalLock: Story = {
  beforeEach: () => {
    scenario = setupBitcoinOverlayScenario();
    const externalLock = createExternalBitcoinLock();
    scenario.myVault.data.externalLocks[externalLock.lockId] = externalLock;
    displayLock = externalLock;
  },
};

export const Extending: Story = {
  beforeEach: () => {
    scenario = setupBitcoinOverlayScenario();
    setPendingBitcoinRenewal(scenario.bitcoinLocks, scenario.lock);
    displayLock = scenario.lock;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Bitcoin lock options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Extending Bitcoin Lock' }));
  },
};

export const PendingCosign: Story = {
  beforeEach: () => {
    scenario = setupBitcoinOverlayScenario();
    scenario.releaseVaultWaitProgress.value = 42;
    scenario.myVault.data.pendingCosignLocksById.set(scenario.lock.lockId!, {
      targetValue: scenario.lock.fundedSatoshis || scenario.lock.securitizedSatoshis,
      releaseNumber: 1,
      dueFrame: 10_012,
    });
    displayLock = scenario.lock;
  },
};

export const Released: Story = {
  beforeEach: () => {
    scenario = setupBitcoinOverlayScenario();
    scenario.lock.status = BitcoinLockStatus.Released;
    scenario.lock.btcPriceAtRemovalMicrogons = 6_900_000_000n;
    scenario.lock.removalBlockTime = new Date('2026-08-15T16:00:00.000Z');
    scenario.setRelease(
      createBitcoinRelease({
        status: BitcoinReleaseStatus.Complete,
        argonTxFeeMicrogons: 135_000n,
        vaultSignatures: [new Uint8Array([1, 2, 3])],
        cosignBlockNumber: 250_020,
        bitcoinTxid: 'synthetic-complete-release',
        bitcoinConfirmedHeight: 250_026,
      }),
    );
    scenario.financials.liquidAllRecords = [
      { ...scenario.bitcoinLocks.createLockSummary(scenario.lock), unlockAmount: 825_000_000n },
    ];
    scenario.financials.bitcoinLockPerformanceByUuid[scenario.lock.uuid] = { profit: 58_000_000n, percent: 6.8 };
    displayLock = scenario.lock;
  },
};

export const ExternalReleased: Story = {
  beforeEach: () => {
    scenario = setupBitcoinOverlayScenario();
    const externalLock = createExternalBitcoinLock({ lockId: 802 });
    displayLock = externalLock;
  },
};
