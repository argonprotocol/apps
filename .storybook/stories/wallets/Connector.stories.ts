import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { setupBitcoinOverlayScenario } from '../../scenarios/setupBitcoinOverlayScenario.ts';
import { BitcoinLockStatus } from '../../../src-vue/interfaces/IBitcoinLockRecord.ts';
import { useWallets } from '../../../src-vue/stores/wallets.ts';
import Connector from '../../../src-vue/wallets/components/Connector.vue';

const meta = {
  title: 'Wallets/Bitcoin connector',
  component: Connector,
  args: {
    direction: 'left',
    open: false,
  },
  render: args => ({
    components: { Connector },
    setup() {
      return { args, wallet: useWallets().bitcoinWallet };
    },
    template: `
      <div class="flex h-screen w-screen items-center justify-center bg-slate-800">
        <Connector :wallet="wallet" direction="left" :open="args.open" />
      </div>
    `,
  }),
} satisfies Meta<typeof Connector>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NoOpenChannel: Story = {
  beforeEach: () => {
    const scenario = setupBitcoinOverlayScenario();
    scenario.locks.splice(0);
    return () => scenario.cleanup();
  },
};

export const FundedOpenChannel: Story = {
  beforeEach: () => {
    const scenario = setupBitcoinOverlayScenario();
    scenario.lock.status = BitcoinLockStatus.LockFunded;
    scenario.bitcoinLocks.isSecuritizationHoldExpired = () => false;
    scenario.lock.scriptDetails!.p2wshScriptHashHex = scenario.bitcoinLocks
      .createCosignScript({ lock: scenario.lock, fundedSatoshis: scenario.lock.fundedSatoshis })
      .calculateScriptPubkey();
    return () => scenario.cleanup();
  },
};
