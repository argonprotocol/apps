import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { fn, userEvent, within } from 'storybook/test';
import { numericToAlpha, type IMiningSeat, type IMiningFrameDetail } from '@argonprotocol/apps-core';
import AppScreen from '../../components/AppScreen.vue';
import { setupMiningPortfolioScenario } from '../../scenarios/setupMiningPortfolioScenario.ts';
import Mining from '../../../src-vue/screens/Mining.vue';
import MiningSeatsOverlay from '../../../src-vue/overlays/mining/MiningSeatsOverlay.vue';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import { getMining } from '../../../src-vue/stores/mainchain.ts';
import { getMyMiningSeats } from '../../../src-vue/stores/myMiningSeats.ts';
import { getBot } from '../../../src-vue/stores/startup.ts';
import type { IMiningCohortFinancialRecord } from '../../../src-vue/interfaces/db/ICohortFrameRecord.ts';

function createSeats(cohortId: number, seatCount: number): IMiningSeat[] {
  const slotId = cohortId % 10;
  return Array.from({ length: seatCount }, (_, index) => ({
    id: `${numericToAlpha(slotId)}${index + 1}`,
    index,
    slotId,
    miner: {
      startingFrameId: cohortId,
      address: `5SyntheticMiner${cohortId}Seat${index}`,
      isOurs: true,
      bidAmount: 2_000_000n,
      micronotsStaked: 1_000_000n,
    },
    bid: null,
  }));
}

const fetchCurrentMiningSeats = fn<ReturnType<typeof getMining>['fetchCurrentMiningSeats']>();

const meta = {
  title: 'Mining/Seats',
  component: MiningSeatsOverlay,
  args: { isOpen: true, initialView: 'working' },
  beforeEach: async () => {
    setupMiningPortfolioScenario();
    const cohorts: IMiningCohortFinancialRecord[] = [
      { id: 110, seatCountWon: 70, progress: 100 },
      { id: 120, seatCountWon: 63, progress: 6.2 },
    ].map(cohort => ({
      ...cohort,
      transactionFeesTotal: BigInt(cohort.seatCountWon) * 100_000n,
      micronotsStakedPerSeat: 1_000_000n,
      microgonsBidPerSeat: 2_000_000n,
      microgonsToBeMinedPerSeat: 4_000_000n,
      micronotsToBeMinedPerSeat: 1_000_000n,
      argonotPriceAtBid: 14_000_000n,
      closingArgonotPrice: cohort.progress === 100 ? 14_000_000n : 0n,
      microgonsMinedTotal: BigInt(cohort.seatCountWon) * 1_000_000n,
      microgonsMintedTotal: BigInt(cohort.seatCountWon) * 250_000n,
      microgonFeesCollectedTotal: BigInt(cohort.seatCountWon) * 50_000n,
      micronotsMinedTotal: BigInt(cohort.seatCountWon) * 100_000n,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-20T00:00:00.000Z',
    }));
    const seats = getMyMiningSeats();
    Object.assign(seats, {
      miningCohorts: cohorts,
      financialCohortFrames: cohorts.flatMap(cohort => {
        const frameIds = cohort.id === 110 ? [110, 111] : [120];
        return frameIds.map((frameId, index) => ({
          frameId,
          cohortId: cohort.id,
          blocksMinedTotal: 1,
          microgonsMinedTotal: cohort.microgonsMinedTotal / BigInt(frameIds.length),
          microgonsMintedTotal: cohort.microgonsMintedTotal / BigInt(frameIds.length),
          microgonFeesCollectedTotal: cohort.microgonFeesCollectedTotal / BigInt(frameIds.length),
          micronotsMinedTotal: cohort.micronotsMinedTotal / BigInt(frameIds.length),
          microgonToArgonot: cohort.id === 110 && index === 0 ? [1_000_000n, 2_000_000n] : [3_000_000n, 4_000_000n],
          createdAt: cohort.createdAt,
          updatedAt: cohort.updatedAt,
        }));
      }),
      financialRevision: 1,
    });
    seats.activeSeats.seatCount = 63;
    seats.global.seatsTotal = 133;
    fetchCurrentMiningSeats.mockReset();
    fetchCurrentMiningSeats.mockResolvedValue([{ slotId: 0, seats: createSeats(120, 63) }]);
    Object.assign(getMining(), { fetchCurrentMiningSeats });
    const client = await getBot().getClient();
    const fetch = client.fetch.bind(client);
    client.fetch = fn((async (...args) => {
      if (args[0] !== '/mining-frame') return fetch(...args) as ReturnType<typeof client.fetch>;
      const frameId = args[1] as number;
      return {
        frameId,
        totalBidCount: 0,
        winningBids: [],
        slots: [{ slotId: 0, seats: createSeats(frameId, frameId === 110 ? 70 : 63) }],
      } satisfies IMiningFrameDetail;
    }) as typeof client.fetch);
    getBot().getClient = fn(async () => client);
  },
  render: args => ({
    components: { AppScreen, Mining },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openMiningSeatsOverlay', args.initialView));
      function preventOtherCommands(event: Event) {
        const button = event.target instanceof Element ? event.target.closest('button') : null;
        if (button?.matches('[aria-label="View completed mining seats"], [aria-label="View working mining seats"]'))
          return;
        if (button?.textContent?.trim() === 'Seats') return;
        event.preventDefault();
        event.stopPropagation();
      }
      return { preventOtherCommands };
    },
    template:
      '<AppScreen :interactive="true" scenarioLabel="Seat views preview"><div class="h-full" @click.capture="preventOtherCommands" @keydown.capture="preventOtherCommands"><Mining /></div></AppScreen>',
  }),
} satisfies Meta<typeof MiningSeatsOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Working: Story = {};
export const Loading: Story = {
  beforeEach: () => {
    fetchCurrentMiningSeats.mockImplementation(() => new Promise(() => undefined));
  },
  render: args => ({
    components: { AppScreen, MiningSeatsOverlay },
    setup: () => ({ args }),
    template:
      '<AppScreen scenarioLabel="Loading mining seats · Fixed preview"><MiningSeatsOverlay v-bind="args" inert /></AppScreen>',
  }),
};
export const Completed: Story = {
  args: { initialView: 'completed' },
  play: async ({ canvasElement }) => {
    const overlay = await within(canvasElement.ownerDocument.body).findByTestId('MiningSeatsOverlay');
    await userEvent.click(within(overlay).getByRole('button', { name: /^Next$/ }));
  },
};

export const NoWorkingSeats: Story = {
  beforeEach: () => {
    fetchCurrentMiningSeats.mockResolvedValue([]);
  },
};
export const Unavailable: Story = {
  beforeEach: () => {
    fetchCurrentMiningSeats.mockRejectedValue(new Error('Synthetic chain outage'));
  },
};
export const PendingHistory: Story = {
  beforeEach: () => {
    getMyMiningSeats().miningCohorts = [];
  },
};
