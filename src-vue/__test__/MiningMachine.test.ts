import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Config } from '../lib/Config.ts';
import { MiningMachine } from '../lib/MiningMachine.ts';
import { ServerType } from '../interfaces/IConfig.ts';
import { createMockedDbPromise } from './helpers/db.ts';
import { createTestWallet } from './helpers/wallet.ts';
import { INSTANCE_NAME, NETWORK_NAME } from '../lib/Env.ts';

const invokeWithTimeout = vi.hoisted(() => vi.fn<typeof import('../lib/tauriApi.ts').invokeWithTimeout>());
vi.mock('../lib/tauriApi.ts', () => ({ invokeWithTimeout }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args: Record<string, unknown> = {}) => invokeWithTimeout(command, args, 60e3),
}));

let config: Config;
let walletKeys: ReturnType<typeof createTestWallet>['walletKeys'];
let regions = [{ slug: 'atl1', available: true, sizes: ['s-4vcpu-8gb', 's-4vcpu-8gb-amd'] }];
const creationRequests: RequestInit[] = [];
const creationResponses: (Response | Error)[] = [];

beforeEach(async () => {
  creationRequests.length = 0;
  creationResponses.length = 0;
  regions = [{ slug: 'atl1', available: true, sizes: ['s-4vcpu-8gb', 's-4vcpu-8gb-amd'] }];
  invokeWithTimeout.mockReset().mockImplementation(async (command, args) => {
    if (command === 'keychain_info') return { method: 'none' };
    if (command === 'keychain_decrypt') return ['synthetic-digitalocean-token'];
    if (new URL(args.url).hostname.startsWith('atl1.')) return 1n;
    return 10n;
  });

  ({ walletKeys } = createTestWallet('//DigitalOceanFallback'));
  config = new Config(
    createMockedDbPromise({
      userJurisdiction: JSON.stringify({
        ipAddress: '203.0.113.20',
        city: 'Synthetic City',
        region: 'Synthetic Region',
        countryName: 'Synthetic Country',
        countryCode: 'US',
        latitude: '35',
        longitude: '-85',
      }),
    }),
  );
  await config.load();
  config.digitalOceanAccount = { encryptedApiKey: 'encrypted-digitalocean-token' };
  config.serverAdd = { digitalOcean: {} };
  await config.unlock(new Map([['encrypted-digitalocean-token', 'synthetic-digitalocean-token']]), {});

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer synthetic-digitalocean-token');
      if (url.pathname === '/v2/regions') return Response.json({ regions });
      if (url.pathname === '/v2/account/keys') {
        return Response.json({ ssh_keys: [{ id: 'synthetic-key', public_key: walletKeys.sshPublicKey }] });
      }
      if (url.pathname === '/v2/droplets' && init?.method !== 'POST') {
        return Response.json({ droplets: [] });
      }
      if (url.pathname === '/v2/droplets' && init?.method === 'POST') {
        creationRequests.push(init);
        const response = creationResponses.shift();
        if (response instanceof Error) throw response;
        if (response) return response;

        const { region, size } = JSON.parse(init.body as string);
        const advertised = regions.find(entry => entry.slug === region && entry.available);
        if (!advertised?.sizes.includes(size)) {
          return Response.json({ message: 'size is not available in this region' }, { status: 422 });
        }
        return Response.json(
          { droplet: { id: 'synthetic-droplet' }, links: { actions: [{ rel: 'create', href: '/v2/actions/1' }] } },
          { status: 202 },
        );
      }
      if (url.pathname === '/v2/actions/1') return Response.json({ action: { status: 'completed' } });
      if (url.pathname === '/v2/droplets/synthetic-droplet') {
        return Response.json({
          droplet: {
            id: 'synthetic-droplet',
            status: 'active',
            networks: { v4: [{ type: 'public', ip_address: '203.0.113.10' }] },
          },
        });
      }
      throw new Error(`Unexpected DigitalOcean request: ${url.pathname}`);
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

it('does not decrypt a saved credential or create a server without an unlocked session', async () => {
  await config.unlock(new Map(), {});
  await expect(MiningMachine.setup(config, walletKeys)).rejects.toThrow('Reconnect your DigitalOcean API key');
  expect(creationRequests).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  expect(invokeWithTimeout).not.toHaveBeenCalled();
});

it('tries another advertised size when DigitalOcean rejects the preferred size', async () => {
  creationResponses.push(Response.json({ message: 'Size is not available in this region' }, { status: 422 }));

  const details = await MiningMachine.setup(config, walletKeys);

  expect(details).toEqual({
    type: ServerType.DigitalOcean,
    digitalOceanDropletId: 'synthetic-droplet',
    sshUser: 'root',
    ipAddress: '203.0.113.10',
    sshPort: 22,
    workDir: '~',
  });
  expect(creationRequests.map(request => JSON.parse(request.body as string) as unknown)).toMatchObject([
    { region: 'atl1', size: 's-4vcpu-8gb' },
    { region: 'atl1', size: 's-4vcpu-8gb-amd' },
  ]);
});

it('keeps replacements in the current region and reuses them across retries and promotion', async () => {
  config.serverDetails = { ipAddress: '203.0.113.99', sshUser: 'root', type: ServerType.DigitalOcean, workDir: '~' };
  regions.push({ slug: 'nyc3', available: true, sizes: ['s-4vcpu-8gb'] });
  const baseName = `argonot-operator-${NETWORK_NAME}-${INSTANCE_NAME.replace(/\s+/g, '-')}`.toLowerCase();

  const api = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/v2/droplets' && url.searchParams.has('tag_name')) {
      const droplets = creationRequests.map((request, index) => {
        const { name, tags, region } = JSON.parse(request.body as string) as {
          name: string;
          tags: string[];
          region: string;
        };
        return {
          id: index === 0 ? 'synthetic-droplet' : `additional-${index}`,
          name,
          tags,
          status: 'active',
          region: { slug: region },
          networks: { v4: [{ type: 'public', ip_address: `203.0.113.${10 + index}` }] },
        };
      });
      if (url.searchParams.get('tag_name') === walletKeys.miningBotAddress) {
        droplets.push({
          id: 'primary',
          name: baseName,
          tags: [walletKeys.miningBotAddress],
          status: 'active',
          region: { slug: 'nyc3' },
          networks: { v4: [{ type: 'public', ip_address: '203.0.113.99' }] },
        });
      } else {
        return Response.json({
          droplets: droplets.filter(droplet => droplet.tags.includes(url.searchParams.get('tag_name')!)),
        });
      }
      return Response.json({ droplets });
    }
    if (url.pathname === '/v2/droplets' && init?.method === 'POST') {
      const response = await api(input, init);
      if (creationRequests.length === 1) return response;
      return Response.json(
        { droplet: { id: 'additional-1' }, links: { actions: [{ rel: 'create', href: '/v2/actions/1' }] } },
        { status: 202 },
      );
    }
    if (url.pathname === '/v2/droplets/additional-1') {
      return Response.json({
        droplet: {
          id: 'additional-1',
          status: 'active',
          networks: { v4: [{ type: 'public', ip_address: '203.0.113.11' }] },
        },
      });
    }
    return api(input, init);
  });

  const allocation = { createAdditionalServer: true, serverRecordId: 'server-2' };
  const additional = await MiningMachine.setup(config, walletKeys, undefined, allocation);
  expect(additional.ipAddress).toBe('203.0.113.10');
  expect(creationRequests.map(request => JSON.parse(request.body as string) as unknown)).toMatchObject([
    {
      name: `${baseName}-2`,
      region: 'nyc3',
      size: 's-4vcpu-8gb',
      image: 'ubuntu-24-04-x64',
      tags: [walletKeys.miningBotAddress, 'argon-server-server-2'],
    },
  ]);
  expect(await MiningMachine.setup(config, walletKeys, undefined, allocation)).toEqual(additional);
  const primary = await MiningMachine.setup(config, walletKeys);
  expect(primary.ipAddress).toBe('203.0.113.99');
  const replacement = await MiningMachine.setup(config, walletKeys, undefined, {
    createAdditionalServer: true,
    serverRecordId: 'server-3',
  });
  config.serverDetails = additional;
  expect(await MiningMachine.setup(config, walletKeys)).toEqual(additional);
  expect(creationRequests).toHaveLength(2);
  expect(additional.digitalOceanDropletId).toBe('synthetic-droplet');
  expect(replacement).toMatchObject({ ipAddress: '203.0.113.11', digitalOceanDropletId: 'additional-1' });
  expect(
    await MiningMachine.setup(config, walletKeys, undefined, {
      createAdditionalServer: true,
      serverRecordId: 'server-3',
    }),
  ).toEqual(replacement);
  expect(JSON.parse(creationRequests[1].body as string)).toMatchObject({ name: `${baseName}-3`, region: 'nyc3' });
});

it.each([
  { available: false, sizes: ['s-4vcpu-8gb'] },
  { available: true, sizes: ['s-1vcpu-1gb'] },
])('falls back when the current region cannot provide a suitable replacement: %j', async availability => {
  config.serverDetails = { ipAddress: '203.0.113.99', sshUser: 'root', type: ServerType.DigitalOcean, workDir: '~' };
  regions.push({ slug: 'nyc3', ...availability });

  const api = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/v2/droplets' && url.searchParams.get('tag_name') === walletKeys.miningBotAddress) {
      return Response.json({
        droplets: [
          {
            id: 'primary',
            status: 'active',
            region: { slug: 'nyc3' },
            networks: { v4: [{ type: 'public', ip_address: '203.0.113.99' }] },
          },
        ],
      });
    }
    return api(input, init);
  });

  const replacement = await MiningMachine.setup(config, walletKeys, undefined, {
    createAdditionalServer: true,
    serverRecordId: 'server-2',
  });

  expect(replacement.ipAddress).toBe('203.0.113.10');
  expect(creationRequests.map(request => JSON.parse(request.body as string) as unknown)).toMatchObject([
    { region: 'atl1', size: 's-4vcpu-8gb' },
  ]);
});

it('uses an available region instead of requesting an unchecked New York fallback', async () => {
  regions = [
    { slug: 'atl1', available: true, sizes: [] },
    { slug: 'nyc3', available: true, sizes: [] },
    { slug: 'tor1', available: true, sizes: ['s-4vcpu-8gb-amd'] },
  ];

  const details = await MiningMachine.setup(config, walletKeys);

  expect(details.ipAddress).toBe('203.0.113.10');
  expect(creationRequests.map(request => JSON.parse(request.body as string) as unknown)).toMatchObject([
    { region: 'tor1', size: 's-4vcpu-8gb-amd' },
  ]);
});

it('tries another region after all advertised sizes in the preferred region are rejected', async () => {
  regions.push({ slug: 'tor1', available: true, sizes: ['s-4vcpu-8gb'] });
  creationResponses.push(
    Response.json({ message: 'size is not available in this region' }, { status: 422 }),
    Response.json({ message: 'size is not available in this region' }, { status: 422 }),
  );

  const details = await MiningMachine.setup(config, walletKeys);

  expect(details.ipAddress).toBe('203.0.113.10');
  expect(creationRequests.map(request => JSON.parse(request.body as string) as unknown)).toMatchObject([
    { region: 'atl1', size: 's-4vcpu-8gb' },
    { region: 'atl1', size: 's-4vcpu-8gb-amd' },
    { region: 'tor1', size: 's-4vcpu-8gb' },
  ]);
});

it('finishes with an actionable error after every advertised option is rejected', async () => {
  creationResponses.push(
    Response.json({ message: 'size is not available in this region' }, { status: 422 }),
    Response.json({ message: 'size is not available in this region' }, { status: 422 }),
  );

  await expect(MiningMachine.setup(config, walletKeys)).rejects.toThrow(
    'DigitalOcean has no capacity for the available 4 CPU / 8 GB machines. Please try again later.',
  );
  expect(creationRequests.map(request => JSON.parse(request.body as string) as unknown)).toMatchObject([
    { region: 'atl1', size: 's-4vcpu-8gb' },
    { region: 'atl1', size: 's-4vcpu-8gb-amd' },
  ]);
});

it('does not request a machine when every advertised region is unavailable or lacks a supported size', async () => {
  regions = [
    { slug: 'atl1', available: false, sizes: ['s-4vcpu-8gb'] },
    { slug: 'nyc3', available: true, sizes: ['s-1vcpu-1gb'] },
  ];

  await expect(MiningMachine.setup(config, walletKeys)).rejects.toThrow(
    'DigitalOcean has no available 4 CPU / 8 GB machines in the supported regions. Please try again later.',
  );
  expect(creationRequests).toHaveLength(0);
});

it.each([
  { reason: 'authorization', status: 401, message: 'Unauthorized' },
  { reason: 'account limits', status: 422, message: 'Droplet limit exceeded' },
  { reason: 'server failure', status: 500, message: 'Internal server error' },
])('stops after a creation rejection caused by $reason', async ({ status, message }) => {
  creationResponses.push(Response.json({ message }, { status }));

  await expect(MiningMachine.setup(config, walletKeys)).rejects.toThrow(
    `Failed to create DigitalOcean droplet - ${message}`,
  );
  expect(creationRequests).toHaveLength(1);
});

it('does not create another machine after an ambiguous transport failure', async () => {
  creationResponses.push(new Error('Request timed out'));

  await expect(MiningMachine.setup(config, walletKeys)).rejects.toThrow('Request timed out');
  expect(creationRequests).toHaveLength(1);
});
