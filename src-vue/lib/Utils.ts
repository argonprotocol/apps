import { bigIntMin, getPercent, JsonExt, percentOf, type IBlockHeaderInfo } from '@argonprotocol/apps-core';
import { INSTANCE_NAME, IS_TEST, NETWORK_NAME } from './Env.ts';
import { appConfigDir, join } from '@tauri-apps/api/path';
import { hexToU8a, u8aToHex } from '@argonprotocol/mainchain';
import { formatEther, type Address, type PublicClient } from 'viem';
import { sepolia } from 'viem/chains';

export { getPercent, percentOf };
export { convertFromSqliteFields } from '@argonprotocol/apps-core';

export type BlockPosition = Pick<IBlockHeaderInfo, 'blockNumber'> & { extrinsicIndex?: number };

export function compareBlockPosition(left: BlockPosition, right: BlockPosition): number {
  return left.blockNumber - right.blockNumber || (left.extrinsicIndex ?? -1) - (right.extrinsicIndex ?? -1);
}

export function assignIfUnset<T extends object, K extends keyof T>(
  target: T,
  source: Pick<T, K>,
  fields: readonly K[],
) {
  for (const field of fields) target[field] = target[field] ?? source[field];
}

export const OPERATOR_NAME_REQUIREMENTS =
  'Operator name must start with a capital letter, use up to 18 letters or numbers, and cannot include "Vault".';

export function isInt(n: any) {
  if (typeof n === 'string') return !n.includes('.');
  return n % 1 === 0;
}

export function isValidOperatorName(name: string): boolean {
  const trimmedName = name.trim();
  return /^[A-Z][A-Za-z0-9]{0,17}$/.test(trimmedName) && !trimmedName.toLowerCase().includes('vault');
}

export function normalizeOperatorNameInput(name: string): string {
  const allowedCharacters = name.replace(/[^A-Za-z0-9]/g, '').slice(0, 18);
  return allowedCharacters.replace(/^[a-z]/, firstLetter => firstLetter.toUpperCase());
}

export function getOperatorNameInputNotice(enteredName: string, normalizedName: string): string {
  if (/[^A-Za-z0-9]/.test(enteredName)) {
    return 'Operator names can only use letters and numbers; spaces and symbols were removed.';
  }
  if (/^[a-z]/.test(enteredName)) {
    return 'Operator names start with a capital letter, so the first letter was capitalized.';
  }
  if (normalizedName.toLowerCase().includes('vault')) {
    return 'Operator names cannot include "Vault".';
  }
  return '';
}

export async function getInstanceConfigDir(): Promise<string> {
  return await join(await appConfigDir(), NETWORK_NAME, INSTANCE_NAME);
}

export function abbreviateAddress(address: string, length = 4) {
  return address.slice(0, 6) + '...' + address.slice(-length);
}

export function getUniswapMarketUrl(tokenAddress: Address, chainId: number): string {
  if (chainId === sepolia.id) {
    return `https://app.uniswap.org/swap?chain=sepolia&outputCurrency=${tokenAddress}`;
  }
  return `https://app.uniswap.org/explore/tokens/ethereum/${tokenAddress}`;
}

export function formatEvmNativeFeeWei(valueWei: bigint, maximumFractionDigits = 14) {
  const [wholePart, fractionalPart = ''] = formatEther(valueWei).split('.');
  const trimmedFractionalPart = fractionalPart.replace(/0+$/, '').slice(0, maximumFractionDigits);

  return trimmedFractionalPart
    ? `${BigInt(wholePart).toLocaleString('en-US')}.${trimmedFractionalPart}`
    : BigInt(wholePart).toLocaleString('en-US');
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function logStartupTiming({
  milestone,
  startedAt,
  details = {},
}: {
  milestone: string;
  startedAt?: number;
  details?: Record<string, unknown>;
}): void {
  if (IS_TEST) return;

  const measuredAt = performance.now();
  const timing: Record<string, unknown> = {
    milestone,
    sinceNavigationMs: Math.round(measuredAt),
    ...details,
  };
  if (startedAt !== undefined) timing.durationMs = Math.round(measuredAt - startedAt);
  console.info('[StartupTiming]', timing);
}

export function toSqlParams(
  params: (bigint | number | string | Uint8Array | Date | boolean | object | null | undefined)[],
): (string | number | Uint8Array | null | Date)[] {
  return params.map(param => {
    if (param === undefined || param === null) {
      return null; // SQLite uses null for undefined values
    }
    if (typeof param === 'boolean') {
      return toSqliteBoolean(param);
    } else if (typeof param === 'bigint') {
      return param.toString();
    } else if (typeof param === 'object' && !(param instanceof Uint8Array) && !(param instanceof Date)) {
      return JsonExt.stringify(param);
    } else if (ArrayBuffer.isView(param)) {
      return u8aToHex(param);
    }
    return param;
  });
}

export function toSqliteBoolean(bool: boolean): number {
  return bool ? 1 : 0;
}

export function fromSqliteBoolean(num: number): boolean {
  return num === 1;
}

export function clampProgressValue<T extends bigint | number>(current: T, target: T): T {
  return current > target ? target : current;
}

export function takeFifoLots<T extends { amount: bigint }>(
  lots: T[],
  quantity: bigint,
  isAvailable: (lot: T) => boolean = () => true,
): T[] {
  const taken: T[] = [];
  let remaining = quantity;

  for (let index = 0; index < lots.length && remaining > 0n; ) {
    const lot = lots[index];
    if (!isAvailable(lot)) {
      index += 1;
      continue;
    }

    const amount = bigIntMin(lot.amount, remaining);
    taken.push({ ...lot, amount });
    lot.amount -= amount;
    remaining -= amount;
    if (lot.amount === 0n) lots.splice(index, 1);
    else index += 1;
  }
  return taken;
}

export function getCappedPercent(current: bigint | number, target: bigint | number): number {
  return Math.max(0, Math.min(getPercent(current, target), 100));
}

export function toSqliteBigInt(num: bigint): number {
  return Number(num);
}

export function fromSqliteBigInt(num: number | string | bigint): bigint {
  try {
    if (typeof num === 'string') {
      return BigInt(num);
    }
    if (typeof num === 'bigint') {
      return num;
    }
    return BigInt(Math.floor(num));
  } catch (e) {
    console.log('num', num);
    console.error('Error converting sqlite bigint', e);
    throw e;
  }
}

export function convertSqliteBooleans<T = any>(obj: any, booleanFields: string[]): T {
  // Handle array of objects
  if (Array.isArray(obj)) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return obj.map(item => convertSqliteBooleans(item, booleanFields)) as T;
  }

  // Handle single object
  return booleanFields.reduce((acc, fieldName) => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    if (!(fieldName in obj)) return acc;
    acc[fieldName] = fromSqliteBoolean(obj[fieldName]);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return acc;
  }, obj) as T;
}

export function convertSqliteBigInts<T = any>(obj: any, bigIntFields: string[]): T {
  // Handle array of objects
  if (Array.isArray(obj)) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return obj.map(item => convertSqliteBigInts(item, bigIntFields)) as T;
  }

  // Handle single object
  return bigIntFields.reduce((acc, fieldName) => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    if (!(fieldName in obj)) return acc;
    acc[fieldName] = fromSqliteBigInt(obj[fieldName]);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return acc;
  }, obj) as T;
}

export const instanceChecks = new WeakSet<any>();

export function ensureOnlyOneInstance(constructor: any) {
  if (IS_TEST) return; // Skip in CI to allow tests to run
  if (instanceChecks.has(constructor)) {
    console.log(new Error().stack);
    throw new Error(`${constructor.name} already initialized`);
  }
  instanceChecks.add(constructor);
}

export function resetOnlyOneInstance(constructor: any) {
  instanceChecks.delete(constructor);
  constructor.isInitialized = false;
}

export function getOrdinalSuffix(n: number): string {
  // Handle special teen cases: 11th, 12th, 13th
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) {
    return 'th';
  }

  // Otherwise, use last digit
  switch (n % 10) {
    case 1:
      return 'st';
    case 2:
      return 'nd';
    case 3:
      return 'rd';
    default:
      return 'th';
  }
}

export function generateProgressLabel(
  blockCount: number,
  expectedBlockCount: number,
  options: { prefix?: string; blockType?: 'Argon' | 'Bitcoin' } = {},
) {
  const prefix = options.prefix ? `${options.prefix}... ` : '';
  const blockType = options.blockType ? `${options.blockType} ` : '';
  if (blockCount === expectedBlockCount) {
    return `${prefix}Waiting for ${blockType}Finalization...`;
  }

  const num = Math.max(-1, blockCount) + 2;
  const ordinalSuffix = getOrdinalSuffix(num);
  return `${prefix}Waiting for ${num}${ordinalSuffix} ${blockType}Block...`;
}

export function getEthereumReceiptFeeWei(receipt: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>): bigint {
  return receipt.gasUsed * receipt.effectiveGasPrice + (receipt.blobGasUsed ?? 0n) * (receipt.blobGasPrice ?? 0n);
}
