import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { fn, mocked, userEvent, within } from 'storybook/test';
import { encodeAddress } from '@polkadot/util-crypto';
import { stringToU8a } from '@polkadot/util';
import type { ArgonClient } from '@argonprotocol/apps-core';
import { MotionGlobalConfig } from 'motion-v';
import { confirm } from '@tauri-apps/plugin-dialog';
import type { LiveQueryRecord } from '@argonprotocol/runtime-client';
import AddressBookOverlay from '../../../src-vue/overlays/AddressBookOverlay.vue';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import { TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import { getAddressBook } from '../../../src-vue/stores/addressBook.ts';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import { getMainchainClient } from '../../../src-vue/stores/mainchain.ts';

const meta = {
  title: 'Wallets/Address book',
  component: AddressBookOverlay,
  beforeEach: () => {
    MotionGlobalConfig.skipAnimations = true;
    setupAppScenario({ selectedTab: TopTab.Home });
    mocked(confirm).mockResolvedValue(true);
    const operator = encodeAddress(new Uint8Array(32).fill(24));
    const upstream = encodeAddress(new Uint8Array(32).fill(25));
    const profiles = new Map([
      [
        operator,
        {
          name: stringToU8a('ExampleOperator'),
          upstreamAccount: upstream,
          vaultAccount: encodeAddress(new Uint8Array(32).fill(23)),
          miningAccount: encodeAddress(new Uint8Array(32).fill(33)),
        },
      ],
      [
        upstream,
        {
          name: stringToU8a('ExampleUpstream'),
          upstreamAccount: null,
          vaultAccount: upstream,
          miningAccount: upstream,
        },
      ],
    ]);
    const roleAddresses = [23, 33].map(byte => encodeAddress(new Uint8Array(32).fill(byte)));
    mocked(getMainchainClient).mockResolvedValue({
      query: {
        operationalAccounts: {
          operationalAccounts: fn(async (address: string) => profiles.get(address) ?? null),
          operationalAccountBySubAccount: fn(async (address: string) =>
            roleAddresses.includes(address) ? operator : null,
          ),
        },
        miningSlot: {
          pendingBids: fn(async () => null),
          bidsForNextSlotCohort: fn(async () => [
            {
              accountId: encodeAddress(new Uint8Array(32).fill(35)),
              externalFundingAccount: encodeAddress(new Uint8Array(32).fill(33)),
              bid: 100_000n,
              argonots: 10_000n,
              authorityKeys: { grandpa: `0x${'11'.repeat(32)}`, blockSealAuthority: `0x${'22'.repeat(32)}` },
              startingFrameId: 120,
              bidAtTick: 1,
            } satisfies NonNullable<LiveQueryRecord<'miningSlot', 'bidsForNextSlotCohort'>>[number],
          ]),
          accountIndexLookup: fn(async () => null),
        },
      },
    } as unknown as ArgonClient);
  },
  render: () => ({
    components: { AddressBookOverlay },
    template: `<div class="relative flex h-screen justify-end p-8">
      <span class="absolute top-2 left-3 text-sm text-slate-500">Interactive address book · Example contacts</span>
      <AddressBookOverlay />
    </div>`,
  }),
} satisfies Meta<typeof AddressBookOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const YourAddress: Story = {
  play: async () => {
    basicEmitter.emit('openAddressBookOverlay');
  },
};

export const SavedContacts: Story = {
  play: async () => {
    await getAddressBook().saveContact({
      name: 'Example Contact',
      upstreamName: 'ExampleUpstream',
      address: encodeAddress(new Uint8Array(32).fill(23)),
      miningAddress: encodeAddress(new Uint8Array(32).fill(33)),
    });
    basicEmitter.emit('openAddressBookOverlay');
  },
};

export const AddContact: Story = {
  play: async ({ canvasElement }) => {
    basicEmitter.emit('openAddressBookOverlay');
    const preview = within(canvasElement.ownerDocument.body);
    await userEvent.click(await preview.findByRole('button', { name: 'Add contact' }));
    await userEvent.type(
      await preview.findByLabelText('Main wallet address'),
      encodeAddress(new Uint8Array(32).fill(33)),
    );
    await userEvent.click(await preview.findByRole('button', { name: 'Look up names' }));
  },
};
