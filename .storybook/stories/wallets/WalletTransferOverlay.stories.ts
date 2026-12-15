import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { userEvent, within } from 'storybook/test';
import { setupWalletTransferScenario, type WalletTransferScenario } from '../../scenarios/setupWalletScenario.ts';
import basicEmitter, { type IWalletOverlayOptions } from '../../../src-vue/emitters/basicEmitter.ts';
import WalletOverlay from '../../../src-vue/wallets/WalletOverlay.vue';
import { useWallets } from '../../../src-vue/stores/wallets.ts';

let request: IWalletOverlayOptions;
const fixedPreview = Vue.ref(false);

const meta = {
  title: 'Wallets/Cross-chain transfer',
  render: () => ({
    components: { WalletOverlay },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openWalletOverlay', request));
      return { fixedPreview };
    },
    template: `
      <div class="relative h-screen w-screen overflow-hidden">
        <WalletOverlay />
        <div
          v-if="fixedPreview"
          data-testid="WalletTransferOverlay.fixedPreviewGuard"
          class="fixed inset-0 z-[999] cursor-not-allowed"
          aria-label="Transfer controls are disabled in this fixed preview"
        >
          <span class="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 rounded bg-slate-900 px-3 py-1.5 text-sm font-semibold text-white shadow">
            Fixed state preview
          </span>
        </div>
      </div>
    `,
  }),
} satisfies Meta<typeof WalletOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

function useScenario(state: WalletTransferScenario) {
  fixedPreview.value = false;
  const scenario = setupWalletTransferScenario(state);
  const isInbound = ['inboundForm', 'inboundRelay', 'completeInbound'].includes(state);
  if (isInbound) {
    const ethereumWallet = useWallets().ethereumWallets.find(41);
    if (!ethereumWallet) throw new Error('Ethereum Treasury story wallet is missing.');
    request = { wallet: ethereumWallet, view: 'main' };
  } else {
    request = { wallet: useWallets().argonWallets.defaultArgonWallet, view: 'send' };
  }
  return scenario.cleanup;
}

async function getInboundCanvas() {
  await waitForWalletOverlay();
  return within(document.body);
}

async function getOutboundCanvas() {
  await waitForWalletOverlay();
  return within(document.body);
}

async function waitForWalletOverlay() {
  await within(document.body).findByTestId('WalletOverlay');
}

async function waitForTransferProgress(canvas: ReturnType<typeof within>) {
  await canvas.findByRole('button', { name: 'Create Another Transaction' });
  await new Promise(resolve => setTimeout(resolve, 350));
}

async function submitTransfer(canvas: ReturnType<typeof within>) {
  const sendAmount = canvas.queryByTestId('WalletViewSend.amount');
  if (sendAmount) {
    const input = within(sendAmount).getByTestId('input-number');
    await userEvent.clear(input);
    await userEvent.type(input, '50');
  }
  await userEvent.click(await canvas.findByRole('button', { name: /Initiate Transfer/ }));
}

const stories = {
  inboundForm: {
    beforeEach: () => useScenario('inboundForm'),
    play: waitForWalletOverlay,
  },

  outboundForm: {
    beforeEach: () => useScenario('outboundForm'),
    play: waitForWalletOverlay,
  },

  inboundRelay: {
    beforeEach: () => useScenario('inboundRelay'),
    play: async () => {
      const canvas = await getInboundCanvas();
      await submitTransfer(canvas);
      await waitForTransferProgress(canvas);
    },
  },

  submittingOutbound: {
    beforeEach: () => useScenario('submittingOutbound'),
    play: async () => {
      const canvas = await getOutboundCanvas();
      await submitTransfer(canvas);
      await waitForTransferProgress(canvas);
    },
  },

  attentionError: {
    beforeEach: () => useScenario('attentionError'),
    play: async () => {
      const canvas = await getOutboundCanvas();
      await submitTransfer(canvas);
      await waitForTransferProgress(canvas);
    },
  },

  completeInbound: {
    beforeEach: () => useScenario('completeInbound'),
    play: async () => {
      const canvas = await getInboundCanvas();
      await submitTransfer(canvas);
      await waitForTransferProgress(canvas);
    },
  },

  completeOutbound: {
    beforeEach: () => useScenario('completeOutbound'),
    play: async () => {
      const canvas = await getOutboundCanvas();
      await submitTransfer(canvas);
      await waitForTransferProgress(canvas);
    },
  },
} satisfies Partial<Record<WalletTransferScenario, Story>>;

export const InboundForm = stories.inboundForm;
export const OutboundForm = stories.outboundForm;
export const InboundRelay = stories.inboundRelay;
export const SubmittingOutbound = stories.submittingOutbound;
export const AttentionError = stories.attentionError;
export const CompleteInbound = stories.completeInbound;
export const CompleteOutbound = stories.completeOutbound;

export const ArgonAddress: Story = {
  beforeEach: () => useScenario('outboundForm'),
  play: async () => {
    const canvas = await getOutboundCanvas();
    const destination = within(canvas.getByTestId('WalletViewSend.destination'));

    await userEvent.click(destination.getByTestId('WalletViewSend.destinationMenu'));
    await userEvent.click(canvas.getByTestId('Another Argon Wallet'));
  },
};

export const RestrictedFundsError: Story = {
  beforeEach: () => useScenario('outboundRestrictedFundsError'),
  play: async () => {
    const canvas = await getOutboundCanvas();
    await submitTransfer(canvas);
    await waitForTransferProgress(canvas);
    canvas.getByTestId('WalletOverlay').inert = true;
    fixedPreview.value = true;
  },
};

export const BitcoinAddress: Story = {
  beforeEach: () => useScenario('outboundBitcoin'),
  play: async () => {
    const canvas = await getOutboundCanvas();

    await userEvent.click(canvas.getByTestId('WalletViewSend.token'));
    await userEvent.click(canvas.getByTestId('BTC'));

    const destination = within(canvas.getByTestId('WalletViewSend.destination'));
    await userEvent.click(destination.getByTestId('WalletViewSend.destinationMenu'));
  },
};
