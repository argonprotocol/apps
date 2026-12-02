import { type Address, erc20Abi, getAddress } from 'viem';
import { NetworkConfig, UnitOfMeasurement } from '@argonprotocol/apps-core';
import { EvmContracts } from '@argonprotocol/mainchain';
import { type IOtherToken, type IOtherTokenDefinition, WalletForChain, WalletType } from './Wallet.ts';
import {
  createEthereumPublicClient,
  getEthereumExecutionRpcUrl,
  type IEthereumChainConfig,
  loadEthereumChainConfig,
} from './EthereumClient.ts';
import type { Currency } from './Currency.ts';
import { createFinancialPosition, type IEthereumWalletFinancialPosition } from '../interfaces/IFinancialPosition.ts';
import {
  cacheExternalWalletBalances,
  restoreCachedExternalWalletBalances,
  type FinancialCacheTable,
} from './db/FinancialCacheTable.ts';
import type { IWalletRecord } from './db/WalletsTable.ts';

type ITokenBalanceClient = {
  readContract(args: {
    address: Address;
    abi: typeof erc20Abi;
    functionName: 'balanceOf';
    args: [Address];
  }): Promise<bigint>;
  getBalance(args: { address: Address }): Promise<bigint>;
};

const trackedOtherEthereumTokens = [
  {
    symbol: 'ETH',
    decimals: 18,
    address: null,
    chain: 'ethereum',
    unitOfMeasurement: UnitOfMeasurement.ETH,
  },
  {
    symbol: 'USDC',
    decimals: 6,
    address: null,
    chain: 'ethereum',
    unitOfMeasurement: UnitOfMeasurement.USDC,
  },
  {
    symbol: 'USDT',
    decimals: 6,
    address: getAddress('0xdAC17F958D2ee523a2206206994597C13D831ec7'),
    chain: 'ethereum',
    unitOfMeasurement: UnitOfMeasurement.USDT,
  },
  {
    symbol: 'USDE',
    decimals: 18,
    address: getAddress('0x4c9EDD5852cd905f086C759E8383e09bff1E68B3'),
    chain: 'ethereum',
    unitOfMeasurement: UnitOfMeasurement.USDE,
  },
] as const satisfies readonly IOtherTokenDefinition[];
const ETHEREUM_MAINNET_CHAIN_ID = 1;

export class WalletForEthereum extends WalletForChain<WalletType.ethereum> {
  public observedTokens: readonly IOtherToken[] = [];

  private lastBalanceLoadAt = 0;
  private balanceRefreshIsStarted = false;
  private balanceRefreshIntervalId?: number;
  private isLoadingBalances = false;
  private balanceRevision = 0;
  private readonly balanceLoadIntervalMs = 60_000;

  constructor(
    address: string,
    private readonly financialCache?: Promise<FinancialCacheTable>,
    record?: IWalletRecord,
    public readonly isCore = false,
  ) {
    super({ address, type: WalletType.ethereum, record });
  }

  public get id(): number | undefined {
    return this.record?.id;
  }

  public get name(): string {
    return this.record?.name ?? 'Default Ethereum';
  }

  public get isPersisted(): boolean {
    return !!this.record;
  }

  public async refresh(): Promise<void> {
    await this.load({ force: true });
  }

  public async setBalances(tokens: IOtherToken[], complete = true): Promise<void> {
    this.balanceRevision++;
    this.observedTokens = tokens;
    if (!complete) {
      // A missing gateway configuration still allows ETH and USDC reads. Retain balances
      // for the other tokens and only replace the durable cache after a complete read.
      const units = new Set(tokens.map(token => token.unitOfMeasurement));
      const retained = this.data.otherTokens.filter(token => !units.has(token.unitOfMeasurement));
      this.data.otherTokens = [...tokens, ...retained];
      if (this.data.totalMicrogons || this.data.totalMicronots || retained.some(token => token.value > 0n)) {
        this.data.balanceIsCached = true;
      }
      if (!this.data.balanceIsCached) this.data.balanceUpdatedAt = new Date();
      this.data.fetchErrorMsg = '';
      return;
    }

    const argonToken = tokens.find(isEthereumArgonToken);
    const argonotToken = tokens.find(isEthereumArgonotToken);
    const availableMicrogons = argonToken ? convertEthereumTokenBaseUnitsToRuntimeAmount(argonToken.value) : 0n;
    const availableMicronots = argonotToken ? convertEthereumTokenBaseUnitsToRuntimeAmount(argonotToken.value) : 0n;
    const snapshot = {
      ...this.data,
      otherTokens: tokens.filter(token => !isEthereumArgonFamilyToken(token)),
      availableMicrogons,
      availableMicronots,
      totalMicrogons: availableMicrogons + this.data.reservedMicrogons,
      totalMicronots: availableMicronots + this.data.reservedMicronots,
      balanceUpdatedAt: new Date(),
      balanceIsCached: false,
      fetchErrorMsg: '',
    };
    Object.assign(this.data, snapshot);
    await cacheExternalWalletBalances(this.financialCache, 'ethereum', snapshot);
  }

  public static async inspect(addresses: string[]): Promise<WalletForEthereum[]> {
    return await Promise.all(
      addresses.map(async address => {
        const wallet = new WalletForEthereum(address);
        await wallet.load({ startRefresh: false }).catch(() => undefined);
        return wallet;
      }),
    );
  }

  public createFinancialPositions(currency: Currency): IEthereumWalletFinancialPosition[] {
    const wallet = this.data;
    if (wallet.fetchErrorMsg && !wallet.balanceIsCached) {
      return [
        createFinancialPosition('ethereum-wallet-balance', {
          id: `${wallet.address.toLowerCase()}:ethereum:unavailable`,
          label: 'Ethereum balances unavailable',
          lifecycle: 'unavailable',
          wallet,
          asset: 'ethereum:unavailable',
        }),
      ];
    }

    const positions: IEthereumWalletFinancialPosition[] = [];
    const microgons = wallet.availableMicrogons + wallet.reservedMicrogons;
    if (microgons > 0n) {
      positions.push(
        createFinancialPosition('ethereum-wallet-balance', {
          id: `${wallet.address.toLowerCase()}:ethereum:ARGN`,
          label: 'Ethereum ARGN',
          lifecycle: 'available',
          currentValue: microgons,
          wallet,
          asset: 'ethereum:ARGN',
          nativeAmount: microgons,
        }),
      );
    }

    const micronots = wallet.availableMicronots + wallet.reservedMicronots;
    const hasArgonotPrice =
      !!currency.priceIndex.argonotUsdPrice &&
      !currency.priceIndex.argonotUsdPrice.isZero() &&
      !!currency.priceIndex.argonUsdTargetPrice &&
      !currency.priceIndex.argonUsdTargetPrice.isZero();
    if (micronots > 0n) {
      positions.push(
        createFinancialPosition('ethereum-wallet-balance', {
          id: `${wallet.address.toLowerCase()}:ethereum:ARGNOT`,
          label: 'Ethereum ARGNOT',
          lifecycle: 'available',
          currentValue: hasArgonotPrice ? currency.convertMicronotTo(micronots, UnitOfMeasurement.Microgon) : undefined,
          wallet,
          asset: 'ethereum:ARGNOT',
          nativeAmount: micronots,
        }),
      );
    }

    for (const token of wallet.otherTokens) {
      if (token.value <= 0n) continue;

      positions.push(
        createFinancialPosition('ethereum-wallet-balance', {
          id: `${wallet.address.toLowerCase()}:${token.chain}:${token.symbol}`,
          label: `Ethereum ${token.symbol}`,
          lifecycle: 'available',
          currentValue:
            currency.isLoaded && (token.unitOfMeasurement !== UnitOfMeasurement.ETH || currency.hasEthPrice)
              ? currency.convertOtherToMicrogon(token)
              : undefined,
          wallet,
          asset: `${token.chain}:${token.symbol}`,
        }),
      );
    }

    return positions;
  }

  public async load(options: { force?: boolean; startRefresh?: boolean } = {}) {
    await restoreCachedExternalWalletBalances(this.financialCache, 'ethereum', this.data);
    if (!getEthereumExecutionRpcUrl()) return;

    await this.loadBalances({ force: options.force ?? true });
    if (options.startRefresh ?? true) {
      this.startBalanceRefresh();
    }
  }

  public dispose() {
    this.balanceRevision++;
    this.observedTokens = [];
    if (!this.balanceRefreshIsStarted || typeof window === 'undefined') return;
    if (this.balanceRefreshIntervalId !== undefined) window.clearInterval(this.balanceRefreshIntervalId);
    this.balanceRefreshIntervalId = undefined;
    this.balanceRefreshIsStarted = false;
  }

  private async loadBalances(options: { force?: boolean } = {}) {
    const now = Date.now();

    if (this.isLoadingBalances || (!options.force && now - this.lastBalanceLoadAt < this.balanceLoadIntervalMs)) {
      return;
    }

    this.lastBalanceLoadAt = now;
    this.isLoadingBalances = true;
    this.data.fetchErrorMsg = '';
    const balanceRevision = this.balanceRevision;

    try {
      const config = await loadEthereumChainConfig().catch(error => {
        console.warn('Ethereum wallet chain configuration unavailable', error);
        return undefined;
      });
      const tokens = await loadTokens(
        createEthereumPublicClient(),
        getAddress(this.address),
        getEthereumWalletTokenDefinitions(config),
      );
      if (balanceRevision === this.balanceRevision) await this.setBalances(tokens, !!config);
    } catch (error) {
      if (balanceRevision !== this.balanceRevision) return;
      console.error('Ethereum wallet balance load failed', {
        address: this.address,
        error,
      });
      this.observedTokens = [];
      this.data.fetchErrorMsg = 'Unable to load Ethereum token balances.';
    } finally {
      this.isLoadingBalances = false;
    }
  }

  private startBalanceRefresh() {
    if (this.balanceRefreshIsStarted || typeof window === 'undefined') {
      return;
    }

    this.balanceRefreshIsStarted = true;

    this.balanceRefreshIntervalId = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void this.loadBalances();
    }, this.balanceLoadIntervalMs);
  }
}

function isEthereumArgonToken(token: IOtherTokenDefinition): boolean {
  return token.unitOfMeasurement === UnitOfMeasurement.ARGN;
}

function isEthereumArgonotToken(token: IOtherTokenDefinition): boolean {
  return token.unitOfMeasurement === UnitOfMeasurement.ARGNOT;
}

function isEthereumArgonFamilyToken(token: IOtherTokenDefinition): boolean {
  return isEthereumArgonToken(token) || isEthereumArgonotToken(token);
}

export function convertEthereumTokenBaseUnitsToRuntimeAmount(amountBaseUnits: bigint): bigint {
  return amountBaseUnits / EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE;
}

export async function loadTokens(
  client: ITokenBalanceClient,
  walletAddress: Address,
  tokens: readonly IOtherTokenDefinition[],
): Promise<IOtherToken[]> {
  return await Promise.all(
    tokens.map(async token => {
      const rawBalance = token.address
        ? await client.readContract({
            address: token.address,
            abi: erc20Abi,
            functionName: 'balanceOf',
            args: [walletAddress],
          })
        : await client.getBalance({
            address: walletAddress,
          });

      return {
        ...token,
        value: rawBalance,
      };
    }),
  );
}

function getTrackedOtherEthereumTokens(chainConfig?: IEthereumChainConfig): readonly IOtherTokenDefinition[] {
  const tokens = trackedOtherEthereumTokens.map(token =>
    token.unitOfMeasurement === UnitOfMeasurement.USDC
      ? {
          ...token,
          address: getAddress(NetworkConfig.get().ethereumNetwork.usdcTokenAddress),
        }
      : token,
  );

  if (chainConfig?.chainId !== ETHEREUM_MAINNET_CHAIN_ID) {
    const allowedTokens = [UnitOfMeasurement.ETH, UnitOfMeasurement.USDC];
    return tokens.filter(token => allowedTokens.includes(token.unitOfMeasurement));
  }

  return tokens;
}

export function getEthereumWalletTokenDefinitions(
  chainConfig?: IEthereumChainConfig,
): readonly IOtherTokenDefinition[] {
  const otherTokens = getTrackedOtherEthereumTokens(chainConfig);
  if (!chainConfig) return otherTokens;
  return [
    {
      symbol: 'ARGN',
      decimals: 18,
      address: chainConfig.argonTokenAddress,
      chain: 'ethereum',
      unitOfMeasurement: UnitOfMeasurement.ARGN,
    },
    {
      symbol: 'ARGNOT',
      decimals: 18,
      address: chainConfig.argonotTokenAddress,
      chain: 'ethereum',
      unitOfMeasurement: UnitOfMeasurement.ARGNOT,
    },
    ...otherTokens,
  ];
}
