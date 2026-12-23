import { enable as enableAutostart } from '@tauri-apps/plugin-autostart';
import { fetch } from '@argonprotocol/apps-core';
import { IConfigServerAddCustomServer, IConfigServerDetails, ServerType } from '../interfaces/IConfig';
import { Config } from './Config';
import { LocalMachine } from './LocalMachine';
import { ITryServerData, SSH } from './SSH';
import { invokeWithTimeout } from './tauriApi';
import { INSTANCE_NAME, IS_STABLE_BUILD, IS_TEST, NETWORK_NAME } from './Env';
import { WalletKeys } from './WalletKeys.ts';

export class MiningMachineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MiningMachineError';
  }
}

// DigitalOcean API response types
const DEFAULT_DIGITALOCEAN_IMAGE = 'ubuntu-24-04-x64';
const BYTES_PER_GB = 1e9;
export const MINIMUM_INSTALL_DISK_GB = 100;

type IDropletActionLink = { id: number; rel: string; href: string };
type ICreateDropletResponse = {
  links: { actions: IDropletActionLink[] };
  droplet: { id: string };
};
type IDropletNetworkV4 = { ip_address: string; netmask: string; gateway: string; type: string };
type IDroplet = {
  id: string;
  name: string;
  status: string;
  region: { slug: string };
  networks: { v4: IDropletNetworkV4[] };
};

type ISetupOptions = { createAdditionalServer?: boolean; serverRecordId?: string };

export class MiningMachine {
  public static async setup(
    config: Pick<Config, 'serverAdd' | 'serverDetails' | 'digitalOceanApiKey' | 'userJurisdiction'>,
    walletKeys: WalletKeys,
    progressFn?: (pct: number) => void,
    options: ISetupOptions = {},
  ): Promise<IConfigServerDetails> {
    const { createAdditionalServer = false } = options;

    if (config.serverAdd?.digitalOcean) {
      const digitalOceanApiKey = config.digitalOceanApiKey;
      if (!digitalOceanApiKey)
        throw new MiningMachineError('Reconnect your DigitalOcean API key before creating a server.');

      return await this.setupDigitalOcean(digitalOceanApiKey, walletKeys, config, options, progressFn);
    } else if (config.serverAdd?.customServer) {
      return await this.setupCustomServer(
        config.serverAdd.customServer,
        walletKeys.miningBotAddress,
        progressFn,
        createAdditionalServer,
      );
    } else if (config.serverAdd?.localComputer) {
      return await this.setupLocalComputer(walletKeys.sshPublicKey, progressFn, {
        localVmId: options.serverRecordId ?? config.serverDetails.localVmId,
        certificateSourceVmId: config.serverDetails.localVmId,
      });
    } else {
      throw new MiningMachineError('No server creation data found');
    }
  }

  public static async deleteDigitalOceanServer(apiKey: string, dropletId: string): Promise<void> {
    const response = await fetch(`https://api.digitalocean.com/v2/droplets/${encodeURIComponent(dropletId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    if (response.status !== 204) {
      throw new MiningMachineError(`DigitalOcean could not delete the server (HTTP ${response.status}).`);
    }
  }

  public static async findDigitalOceanDropletId(
    apiKey: string,
    tag: string,
    ipAddress?: string,
  ): Promise<string | undefined> {
    const response = await fetch(`https://api.digitalocean.com/v2/droplets?tag_name=${encodeURIComponent(tag)}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    if (!response.ok) throw new MiningMachineError('Could not read DigitalOcean server details.');
    const { droplets } = (await response.json()) as { droplets: IDroplet[] };
    const matches = droplets.filter(
      droplet =>
        !ipAddress ||
        droplet.networks.v4.some(network => network.type === 'public' && network.ip_address === ipAddress),
    );
    if (matches.length !== 1) return;
    return String(matches[0].id);
  }

  public static async testDigitalOcean(apiKey: string) {
    const res = await fetch('https://api.digitalocean.com/v2/droplets', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        name: 'perm-scope-probe',
        region: 'invalid',
        size: 'invalid',
        image: 'invalid',
      }),
    });
    const data = await res.json();
    if (data.id === 'Unauthorized') {
      throw new MiningMachineError('Unauthorized');
    }
  }

  private static async setupSshKeyOnDigitalOcean(
    sshKeyName: string,
    apiKey: string,
    sshPublicKey: string,
  ): Promise<string> {
    const listRes = await fetch('https://api.digitalocean.com/v2/account/keys', {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
    const listData = (await listRes.json()) as {
      ssh_keys: { id: string; fingerprint: string; public_key: string; name: string }[];
    };
    let key = listData.ssh_keys.find(k => k.public_key === sshPublicKey);

    if (!key) {
      const createKeyRes = await fetch('https://api.digitalocean.com/v2/account/keys', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          name: sshKeyName,
          public_key: sshPublicKey,
        }),
      });
      const createKeyData = await createKeyRes.json();
      key = createKeyData.ssh_key;
    }
    if (!key) {
      throw new MiningMachineError('Failed to create SSH key on DigitalOcean');
    }
    return key.id;
  }

  private static async setupDigitalOcean(
    apiKey: string,
    walletKeys: Pick<WalletKeys, 'sshPublicKey' | 'miningBotAddress'>,
    config: Pick<Config, 'userJurisdiction' | 'serverDetails'>,
    setupOptions: ISetupOptions,
    progressFn?: (pct: number) => void,
  ): Promise<IConfigServerDetails> {
    const { sshPublicKey, miningBotAddress: miningBotAccountAddress } = walletKeys;
    const { userJurisdiction: userLocation, serverDetails } = config;
    const { ipAddress: currentIpAddress } = serverDetails;
    const { createAdditionalServer = false, serverRecordId } = setupOptions;

    progressFn?.(5);
    const listRes = await fetch(`https://api.digitalocean.com/v2/droplets?tag_name=${miningBotAccountAddress}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
    const { droplets } = (await listRes.json()) as { droplets: IDroplet[] };
    let candidates = droplets;
    if (serverRecordId) {
      const response = await fetch(
        `https://api.digitalocean.com/v2/droplets?tag_name=argon-server-${encodeURIComponent(serverRecordId)}`,
        {
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        },
      );
      if (!response.ok) throw new MiningMachineError('Could not check the saved DigitalOcean server.');
      candidates = ((await response.json()) as { droplets: IDroplet[] }).droplets;
    }
    const existing = await this.findExistingDigitalOceanDroplet(
      apiKey,
      candidates,
      currentIpAddress,
      createAdditionalServer,
    );
    if (existing) {
      progressFn?.(100);
      return existing;
    }

    let currentRegion: string | undefined;
    if (createAdditionalServer && serverDetails.type === ServerType.DigitalOcean) {
      const current = droplets.find(droplet =>
        droplet.networks.v4.some(network => network.type === 'public' && network.ip_address === currentIpAddress),
      );
      currentRegion = current?.region.slug;
    }
    const dropletOptions = await this.getDigitalOceanDropletOptions(apiKey, userLocation, currentRegion);
    const baseName = `Argonot-Operator-${NETWORK_NAME}-${INSTANCE_NAME.replace(/\s+/g, '-')}`.toLowerCase();
    let dropletName = baseName;
    if (createAdditionalServer) {
      let serverNumber = 2;
      while (droplets.some(droplet => droplet.name === `${baseName}-${serverNumber}`)) serverNumber++;
      dropletName = `${baseName}-${serverNumber}`;
    }
    const sshKey = await this.setupSshKeyOnDigitalOcean(dropletName, apiKey, sshPublicKey);
    progressFn?.(25);
    progressFn?.(40);

    let createData: ICreateDropletResponse | undefined;
    for (const { region, size } of dropletOptions) {
      const createRes = await fetch('https://api.digitalocean.com/v2/droplets', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          name: dropletName,
          region,
          size,
          image: DEFAULT_DIGITALOCEAN_IMAGE,
          ssh_keys: [sshKey],
          tags: [miningBotAccountAddress, ...(serverRecordId ? [`argon-server-${serverRecordId}`] : [])],
        }),
      });
      const responseData = (await createRes.json()) as ICreateDropletResponse;
      if (createRes.status === 202) {
        createData = responseData;
        break;
      }

      const extraDetail = (responseData as { message?: string }).message ?? '';
      console.warn('[MINING_MACHINE] DigitalOcean creation rejected', {
        region,
        size,
        status: createRes.status,
        message: extraDetail,
      });
      if (createRes.status === 422 && extraDetail.toLowerCase().includes('size is not available in this region')) {
        continue;
      }
      if (extraDetail.toLowerCase().includes('invalid image')) {
        throw new MiningMachineError(`DigitalOcean default image ${DEFAULT_DIGITALOCEAN_IMAGE} is no longer supported`);
      }
      throw new MiningMachineError(`Failed to create DigitalOcean droplet${extraDetail ? ` - ${extraDetail}` : ''}`);
    }

    if (!createData) {
      throw new MiningMachineError(
        'DigitalOcean has no capacity for the available 4 CPU / 8 GB machines. Please try again later.',
      );
    }
    progressFn?.(60);

    let progress = 60;
    while (true) {
      const statusLink = createData.links.actions.find(x => x.rel === 'create');
      if (!statusLink) {
        throw new MiningMachineError('DigitalOcean did not return a droplet creation status link');
      }
      const statusRes = await fetch(`https://api.digitalocean.com${statusLink.href}`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      });
      const statusData = await statusRes.json();
      if (statusData.action.status === 'completed') {
        progressFn?.(95);
        const result = await this.fetchDigitalOceanDroplet(apiKey, createData.droplet.id);
        progressFn?.(100);
        return result;
      }
      progress += 1;
      progress = Math.min(90, progress);
      progressFn?.(progress);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  private static async getDigitalOceanDropletOptions(
    apiKey: string,
    userLocation: { latitude: string; longitude: string },
    currentRegion?: string,
  ): Promise<{ region: string; size: string }[]> {
    const fastestRegion = await this.chooseBestDigitalOceanRegion(userLocation);
    const regions = await fetch('https://api.digitalocean.com/v2/regions?per_page=200', {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
    if (!regions.ok) {
      throw new MiningMachineError(`Failed to check DigitalOcean region availability (HTTP ${regions.status})`);
    }
    const regionsData = (await regions.json()) as {
      regions: {
        slug: string;
        available: boolean;
        sizes: string[];
      }[];
    };

    const regionSlugs = new Set([
      currentRegion ?? fastestRegion,
      fastestRegion,
      ...this.findClosestRegions({ lat: Number(userLocation.latitude), long: Number(userLocation.longitude) }),
    ]);
    const preferences = ['s-4vcpu-8gb', 's-4vcpu-8gb-amd', 's-4vcpu-8gb-intel'];
    const options: { region: string; size: string }[] = [];
    for (const slug of regionSlugs) {
      const region = regionsData.regions.find(r => r.slug === slug);
      if (!region?.available) continue;

      for (const size of preferences) {
        if (region.sizes.includes(size)) options.push({ region: slug, size });
      }
    }
    if (options.length === 0) {
      throw new MiningMachineError(
        'DigitalOcean has no available 4 CPU / 8 GB machines in the supported regions. Please try again later.',
      );
    }
    return options;
  }

  public static async chooseBestDigitalOceanRegion(userJurisdiction: {
    longitude: string;
    latitude: string;
  }): Promise<string> {
    const lat = Number(userJurisdiction.latitude);
    const long = Number(userJurisdiction.longitude);
    if (isNaN(lat) || isNaN(long)) {
      console.log(`[MINING_MACHINE] Invalid user location, defaulting to ${DEFAULT_REGION}`, {
        lat,
        long,
        userJurisdiction,
      });
      return DEFAULT_REGION;
    }
    const regions = this.findClosestRegions({ lat, long }).slice(0, 3);
    let best = null;
    let bestMs = BigInt(Number.MAX_SAFE_INTEGER);

    for (const region of regions) {
      const url = `https://${region}.digitaloceanspaces.com/cache_buster_${Date.now()}`;

      const ms = await invokeWithTimeout<bigint>('measure_latency', { url }, 5000).catch(() => bestMs);
      console.log(`[MINING_MACHINE] Latency to region ${region}: ${ms} ms`);
      if (ms < bestMs) {
        bestMs = ms;
        best = region;
      }
    }

    return best ?? DEFAULT_REGION;
  }

  private static findClosestRegions(location: ILatLog): string[] {
    const distances: { region: string; distance: number }[] = [];
    for (const [region, coords] of Object.entries(DO_REGIONS)) {
      const d = haversine(location, coords);
      distances.push({ region, distance: d });
    }
    distances.sort((a, b) => a.distance - b.distance);
    return distances.map(x => x.region);
  }

  private static async fetchDigitalOceanDroplet(apiKey: string, dropletId: string): Promise<IConfigServerDetails> {
    console.log('[MINING_MACHINE] Fetching DigitalOcean droplet', dropletId);
    const res = await fetch(`https://api.digitalocean.com/v2/droplets/${dropletId}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
    const data = (await res.json()) as { droplet: IDroplet };
    const serverDetails = this.extractDigitalOceanServerDetails(data.droplet);
    if (serverDetails) {
      return serverDetails;
    }

    await new Promise(resolve => setTimeout(resolve, 1000));
    return this.fetchDigitalOceanDroplet(apiKey, dropletId);
  }

  private static async findExistingDigitalOceanDroplet(
    apiKey: string,
    droplets: IDroplet[],
    currentIpAddress?: string,
    createAdditionalServer = false,
  ): Promise<IConfigServerDetails | null> {
    if (currentIpAddress) {
      const current = droplets.find(droplet =>
        droplet.networks.v4.some(network => network.ip_address === currentIpAddress),
      );
      if (createAdditionalServer) {
        droplets = droplets.filter(droplet => droplet !== current);
      } else if (current) {
        droplets = [current];
      }
    }
    if (droplets.length === 0) return null;
    if (droplets.length > 1)
      throw new MiningMachineError('Several servers belong to this account. Connect using the server IP address.');

    const serverDetails = this.extractDigitalOceanServerDetails(droplets[0]);
    if (serverDetails) {
      return serverDetails;
    }
    return this.fetchDigitalOceanDroplet(apiKey, droplets[0].id);
  }

  private static extractDigitalOceanServerDetails(droplet: IDroplet): IConfigServerDetails | null {
    if (droplet.status !== 'active') return null;

    const publicNetwork = droplet.networks.v4.find(x => x.type === 'public');
    if (!publicNetwork) return null;

    return {
      type: ServerType.DigitalOcean,
      digitalOceanDropletId: String(droplet.id),
      sshUser: 'root',
      ipAddress: publicNetwork.ip_address,
      sshPort: 22,
      workDir: '~',
    };
  }

  public static async runDockerChecks() {
    const response = {
      isDockerStarted: false,
    };
    try {
      response.isDockerStarted = await LocalMachine.isDockerRunning();
    } catch (e) {
      /* no action */
    }

    return response;
  }

  public static async setupLocalComputer(
    sshPublicKey: string,
    progressFn?: (pct: number) => void,
    options: Parameters<typeof LocalMachine.create>[1] = {},
  ): Promise<IConfigServerDetails> {
    const newServerDetails: IConfigServerDetails = {
      type: ServerType.LocalComputer,
      ipAddress: `127.0.0.1`,
      sshPort: 0,
      sshUser: 'argon',
      workDir: '/app',
      localVmId: options.localVmId,
    };

    progressFn?.(5);
    const dockerChecks = await this.runDockerChecks();
    if (!dockerChecks.isDockerStarted) {
      throw new MiningMachineError('Docker is not running');
    }

    progressFn?.(25);
    try {
      const { sshPort } = await LocalMachine.create(sshPublicKey, options);
      newServerDetails.sshPort = sshPort;
    } catch (err) {
      throw new MiningMachineError(
        `Something went wrong trying to create your local Docker server. Try restarting Docker.`,
      );
    }
    progressFn?.(75);
    if (!IS_TEST && IS_STABLE_BUILD) {
      await invokeWithTimeout('toggle_nosleep', { enable: true }, 5000);
      await enableAutostart();
    }
    progressFn?.(100);

    return newServerDetails;
  }

  private static async setupCustomServer(
    customServer: IConfigServerAddCustomServer,
    miningBotAccountAddress: string,
    progressFn?: (pct: number) => void,
    createAdditionalServer = false,
  ): Promise<IConfigServerDetails> {
    const { port, sshUser, ipAddress, hasRunningBot } = customServer;
    const newServerDetails: IConfigServerDetails = {
      type: ServerType.CustomServer,
      sshPort: port,
      sshUser: sshUser,
      ipAddress: ipAddress,
      workDir: '~',
    };

    // Additional provisioning validates the host over its own connection.
    if (createAdditionalServer) {
      progressFn?.(100);
      return newServerDetails;
    }

    const serverMeta = await (async () => {
      if (hasRunningBot) return {} as ITryServerData;
      try {
        return await SSH.tryConnection(newServerDetails);
      } catch {
        throw new MiningMachineError('A SSH connection could not be established to your server.');
      }
    })();

    if (serverMeta.sshHostKey) newServerDetails.sshHostKey = serverMeta.sshHostKey;

    if (!hasRunningBot && !serverMeta.walletAddress) {
      this.ensureInstallationDiskSpace(serverMeta.availableDiskBytes);
    }
    progressFn?.(100);

    if (serverMeta.walletAddress && serverMeta.walletAddress !== miningBotAccountAddress) {
      throw new MiningMachineError('The server has a different wallet address than your miningBot account.');
    }

    return newServerDetails;
  }

  public static ensureInstallationDiskSpace(availableDiskBytes?: number): void {
    if (availableDiskBytes === undefined) return;
    if (availableDiskBytes >= MINIMUM_INSTALL_DISK_GB * BYTES_PER_GB) return;

    const availableDiskGb = Math.floor(availableDiskBytes / BYTES_PER_GB);
    throw new MiningMachineError(
      `Argon requires at least ${MINIMUM_INSTALL_DISK_GB} GB of available disk space (${availableDiskGb} GB found)`,
    );
  }
}

const R = 6371; // km

function haversine(loc1: ILatLog, loc2: ILatLog): number {
  const { lat: lat1, long: lon1 } = loc1;
  const { lat: lat2, long: lon2 } = loc2;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

interface ILatLog {
  lat: number;
  long: number;
}

const DEFAULT_REGION = 'nyc3';

// only add regions with digitaloceanspaces domains and latest DO sizes/images
const DO_REGIONS = {
  // nyc1: { lat: 40.7128, long: -74.006 }, // New York City
  // nyc2: { lat: 40.7128, long: -74.006 }, // same metro
  nyc3: { lat: 40.7128, long: -74.006 },

  ams3: { lat: 52.3676, long: 4.9041 }, // Amsterdam

  // sfo2: { lat: 37.7749, long: -122.4194 }, // San Francisco
  sfo3: { lat: 37.7749, long: -122.4194 },

  sgp1: { lat: 1.3521, long: 103.8198 }, // Singapore

  lon1: { lat: 51.5072, long: -0.1276 }, // London

  fra1: { lat: 50.1109, long: 8.6821 }, // Frankfurt

  tor1: { lat: 43.6532, long: -79.3832 }, // Toronto

  blr1: { lat: 12.9716, long: 77.5946 }, // Bangalore

  syd1: { lat: -33.8688, long: 151.2093 }, // Sydney

  atl1: { lat: 33.749, long: -84.388 }, // Atlanta
};
