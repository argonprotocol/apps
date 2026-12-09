import { beforeEach, expect, it, vi } from 'vitest';
import { h } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { NavigationMenuList, NavigationMenuRoot } from 'reka-ui';
import type { Config } from '../lib/Config.ts';
import NetworkMenu from '../navigation/NetworkMenu.vue';

const fixture = vi.hoisted(() => ({
  config: { upstreamOperator: undefined as Config['upstreamOperator'] },
}));

vi.mock('../stores/config.ts', () => ({ getConfig: () => fixture.config }));
vi.mock('../stores/mainchain.ts', () => ({
  getMiningFrames: () => ({ currentFrameId: 1, getTickEnd: () => 1_000_000 }),
}));
vi.mock('../assets/clock.svg', () => ({ default: () => null }));

beforeEach(() => {
  fixture.config.upstreamOperator = undefined;
});

it('opens the network countdown without sponsor details for an unsponsored account', async () => {
  const html = await renderToString(
    h(NavigationMenuRoot, { modelValue: 'sponsor' }, () => h(NavigationMenuList, null, () => h(NetworkMenu))),
  );

  expect(html).toContain('The Treasury features of Argon require an invite');
  expect(html).not.toContain('YOU WERE INVITED BY');
  expect(html).not.toContain('View Sponsor Details');
});

it.each([{ name: 'Example Sponsor', accountId: '5SyntheticOperator0123456789' }, { name: 'Example Sponsor' }])(
  'renders the sponsored network menu with the available profile: $accountId',
  async upstream => {
    fixture.config.upstreamOperator = upstream;
    const html = await renderToString(
      h(NavigationMenuRoot, { modelValue: 'sponsor' }, () => h(NavigationMenuList, null, () => h(NetworkMenu))),
    );

    expect(html).toContain('Example Sponsor');
    expect(html).toContain('View Sponsor Details');
    expect(html.includes('5Synth...6789')).toBe(Boolean(upstream.accountId));
  },
);
