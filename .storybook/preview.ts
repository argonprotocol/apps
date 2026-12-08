import type { Preview } from '@storybook/vue3-vite';
import { NetworkConfig } from '@argonprotocol/apps-core';
import { sb, mocked, fn } from 'storybook/test';
import { useStartupStore } from '../src-vue/stores/startup.ts';
import { useMarketStabilizers } from '../src-vue/stores/marketStabilizers.ts';
import { useAttention } from '../src-vue/stores/attention.ts';
import { getBitcoinFissions } from '../src-vue/stores/bitcoin.ts';
import '../src-vue/main.css';

NetworkConfig.setNetwork('localnet');

sb.mock(import('@tauri-apps/plugin-dialog'));
sb.mock(import('@tauri-apps/plugin-opener'), { spy: true });
sb.mock(import('../src-vue/lib/Diagnostics.ts'));
sb.mock(import('@tauri-apps/api/core'), { spy: true });
sb.mock(import('@tauri-apps/api/path'), { spy: true });
sb.mock(import('@tauri-apps/api/event'), { spy: true });
sb.mock(import('@tauri-apps/plugin-fs'), { spy: true });
sb.mock(import('../src-vue/stores/argonBonds.ts'), { spy: true });
sb.mock(import('../src-vue/stores/addressBook.ts'), { spy: true });
sb.mock(import('../src-vue/stores/basics.ts'), { spy: true });
sb.mock(import('../src-vue/stores/bitcoin.ts'), { spy: true });
sb.mock(import('../src-vue/stores/config.ts'));
sb.mock(import('../src-vue/stores/ethereum.ts'), { spy: true });
sb.mock(import('../src-vue/stores/attention.ts'));
sb.mock(import('../src-vue/stores/marketStabilizers.ts'));
sb.mock(import('../src-vue/stores/stabilizerBuys.ts'), { spy: true });
sb.mock(import('../src-vue/stores/startup.ts'));
sb.mock(import('../src-vue/stores/currency.ts'));
sb.mock(import('../src-vue/stores/financials.ts'), { spy: true });
sb.mock(import('../src-vue/stores/earnings.ts'), { spy: true });
sb.mock(import('../src-vue/stores/financialHistory.ts'), { spy: true });
sb.mock(import('../src-vue/stores/helpers/dbPromise.ts'), { spy: true });
sb.mock(import('../src-vue/stores/mainchain.ts'), { spy: true });
sb.mock(import('../src-vue/stores/server.ts'), { spy: true });
sb.mock(import('../src-vue/stores/miningAssetBreakdown.ts'), { spy: true });
sb.mock(import('../src-vue/stores/miningStats.ts'));
sb.mock(import('../src-vue/stores/myMiningSeats.ts'), { spy: true });
sb.mock(import('../src-vue/stores/moveFromEthereum.ts'), { spy: true });
sb.mock(import('../src-vue/stores/moveToEthereum.ts'), { spy: true });
sb.mock(import('../src-vue/stores/tour.ts'), { spy: true });
sb.mock(import('../src-vue/stores/transactions.ts'), { spy: true });
sb.mock(import('../src-vue/stores/upstreamOperator.ts'), { spy: true });
sb.mock(import('../src-vue/stores/vaultingStats.ts'));
sb.mock(import('../src-vue/stores/vaultingAssetBreakdown.ts'), { spy: true });
sb.mock(import('../src-vue/stores/vaults.ts'));
sb.mock(import('../src-vue/stores/wallets.ts'), { spy: true });
sb.mock(import('../src-vue/lib/EthereumClient.ts'));
sb.mock(import('../src-vue/tauri-controls/utils/os.ts'));
sb.mock(import('../src-vue/lib/OperationalAccount.ts'), { spy: true });

const preview: Preview = {
  beforeEach: () => {
    mocked(useStartupStore, { partial: true }).mockReturnValue({ isImporting: false });
    mocked(useMarketStabilizers, { partial: true }).mockReturnValue({
      get liquids() {
        return getBitcoinFissions().getLiquids();
      },
      availableLiquids: [],
      liquidPaydowns: [],
      dates: { admission: {}, opens: {}, closes: {}, releases: {} },
      liquidRepaymentWindows: new Map(),
    });
    mocked(useAttention).mockReturnValue({
      count: 0,
      actionKeys: [],
      hasUnseenActions: false,
      markViewed: fn(),
      acknowledgeStabilizerBuy: fn(),
    } as unknown as ReturnType<typeof useAttention>);
  },
  parameters: {
    layout: 'fullscreen',
  },
};

export default preview;
