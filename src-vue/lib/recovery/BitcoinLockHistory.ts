import { toRuntimeEvent, type HistoricalQueryRecord } from '@argonprotocol/runtime-client';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import {
  bigIntMin,
  BitcoinLock,
  Currency,
  type BlockWatch,
  type IBlockHeaderInfo,
  type ArgonApi,
  type IBitcoinLock,
  type IBitcoinLockDetails,
  type IBitcoinLockFundingUtxo,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import type { HistoricalEvent } from '@argonprotocol/runtime-client/events';
import type { IBitcoinReleaseRecord } from '../../interfaces/IBitcoinReleaseRecord.ts';

type HistoricalBitcoinLock = NonNullable<HistoricalQueryRecord<'bitcoinLocks', 'locksByUtxoId'>>;

// Historical runtimes through spec 158 enforced this window without exposing it as a constant.
const LEGACY_PENDING_CONFIRMATION_BLOCKS = 144;

export type IHistoricalBitcoinLock = Omit<IBitcoinLockDetails, 'lockId' | 'fundingUtxos'> &
  Partial<
    Pick<
      IBitcoinLock,
      | 'microgonsAtTargetPerBtc'
      | 'securitizationCoverageMicrogons'
      | 'securitizationTick'
      | 'fissionedSatoshis'
      | 'cosignerGuarantee'
    >
  > & {
    utxoId: number;
    lockedTargetPrice: bigint;
    liquidityPromised: bigint;
  };

export interface IHistoricalBitcoinReleaseRequest {
  releaseNumber?: number;
  toScriptPubkey: string;
  bitcoinNetworkFee: bigint;
  destinationSatoshis?: bigint;
  changeSatoshis?: bigint;
  cosignDueFrame?: number;
  expectedTransactionId?: string;
  securitizationAtRisk?: bigint;
  liquidRedemptionAmount?: bigint;
}

export function toBitcoinLockDetails(lock: IHistoricalBitcoinLock): IBitcoinLockDetails {
  const {
    utxoId,
    lockedTargetPrice: _lockedTargetPrice,
    liquidityPromised: _liquidityPromised,
    securitizationCoverageMicrogons: _securitizationCoverageMicrogons,
    ...lockDetails
  } = lock;
  return {
    ...lockDetails,
    lockId: utxoId,
    fundingUtxos: [],
  };
}

export async function getHistoricalBitcoinLock(
  client: ArgonApi,
  utxoId: number,
): Promise<IHistoricalBitcoinLock | undefined> {
  const storage: Partial<ArgonApi['query']['bitcoinLocks']> = client.query.bitcoinLocks;
  if (!('locksById' in storage) && !('locksByUtxoId' in storage)) {
    throw new Error('Bitcoin lock storage is unavailable at this historical block.');
  }

  if ('locksById' in storage) {
    const lock = await getHistoricalBitcoinLockDetails(client, utxoId);
    if (!lock) return;
    return { ...lock, utxoId, lockedTargetPrice: lock.microgonsAtTargetPerBtc, liquidityPromised: 0n };
  }

  const lock: HistoricalBitcoinLock | null = await client.query.bitcoinLocks.locksByUtxoId(utxoId);
  if (!lock) return;

  const securitizedSatoshis = lock.satoshis;
  let fundedSatoshis = lock.utxoSatoshis ?? 0n;
  // Before actual funding amounts were stored, verification required the exact requested amount.
  if (lock.utxoSatoshis === undefined && (lock.isFunded ?? lock.isVerified)) fundedSatoshis = securitizedSatoshis;
  const lockedTargetPrice = lock.lockedTargetPrice ?? lock.lockedMarketRate ?? lock.peggedPrice ?? lock.lockPrice;
  if (securitizedSatoshis === undefined || lockedTargetPrice === undefined) {
    throw new Error(`Bitcoin lock ${utxoId} does not contain securitization economics`);
  }

  const wscriptHash = lock.utxoScriptPubkey.value.wscriptHash.replace('0x', '');
  const [fingerprint, cosignHdIndex, claimHdIndex] = lock.vaultXpubSources;
  const createdAtHeight = lock.createdAtHeight;

  return {
    utxoId,
    p2wshScriptHashHex: `0x0020${wscriptHash}`,
    vaultId: lock.vaultId,
    lockedTargetPrice,
    liquidityPromised: lock.liquidityPromised ?? 0n,
    ownerAccount: lock.ownerAccount,
    securitizationRatio: lock.securitizationRatio?.toNumber() ?? 1,
    securitizedSatoshis,
    fundedSatoshis,
    vaultPubkey: lock.vaultPubkey,
    vaultClaimPubkey: lock.vaultClaimPubkey,
    ownerPubkey: lock.ownerPubkey,
    vaultXpubSources: {
      parentFingerprint: hexToU8a(fingerprint),
      cosignHdIndex,
      claimHdIndex,
    },
    vaultClaimHeight: lock.vaultClaimHeight,
    openClaimHeight: lock.openClaimHeight,
    createdAtHeight,
    securitizationHoldExpirationBitcoinHeight: createdAtHeight + LEGACY_PENDING_CONFIRMATION_BLOCKS + 1,
    securityFees: lock.securityFees ?? 0n,
    isFlexible: lock.isFlexible ?? lock.isBackfill ?? false,
    couponFeesPaid: lock.couponPaidFees ?? 0n,
    fundHoldExtensionsByBitcoinExpirationHeight: Object.fromEntries(
      Object.entries(lock.fundHoldExtensions ?? {}).map(([height, amount]) => [Number(height), amount]),
    ),
    createdAtArgonBlock: lock.createdAtArgonBlock ?? 0,
  };
}

/** A later cancellation in the same batch can remove an unfunded Lock before this snapshot. */
export async function getHistoricalBitcoinLockGuarantee({
  api,
  blockWatch,
  block,
  event,
}: {
  api: ArgonApi;
  blockWatch: BlockWatch;
  block: IBlockHeaderInfo;
  event: Extract<HistoricalEvent, { method: 'BitcoinLockGuaranteeSet' | 'BitcoinLockResecuritized' }>;
}): Promise<{ lock: IBitcoinLock; isRemoved: boolean }> {
  const current = await getHistoricalBitcoinLockDetails(api, event.data.lockId);
  if (current) return { lock: current, isRemoved: false };

  const previousApi = await blockWatch.getApi({
    blockNumber: block.blockNumber - 1,
    blockHash: block.parentHash,
  });
  const previous = await getHistoricalBitcoinLockDetails(previousApi, event.data.lockId);
  if (!previous || previous.fundedSatoshis !== 0n) {
    throw new Error(`Bitcoin Lock #${event.data.lockId} is missing its finalized guarantee.`);
  }

  const basis = event.data.securitizationBasis;
  const priceIndex = await Currency.fetchPriceIndex(api);
  const lock = {
    ...previous,
    securitizedSatoshis: basis.satoshis,
    microgonsAtTargetPerBtc: basis.microgonsAtTargetPerBtc,
    securitizationTick: 'tick' in basis ? basis.tick : block.tick,
    securitizationCoverageMicrogons: BitcoinLock.calculateLiquidityPromised({
      priceIndex,
      satoshis: basis.satoshis,
      microgonsAtTargetPerBtc: basis.microgonsAtTargetPerBtc,
    }),
  };
  return { lock, isRemoved: true };
}

/** Normalize the native Lock storage used since runtime 159, including saved transaction inclusion blocks. */
export async function getHistoricalBitcoinLockDetails(
  client: ArgonApi,
  lockId: number,
): Promise<IBitcoinLock | undefined> {
  const lock = await client.query.bitcoinLocks.locksById(lockId);
  if (!lock) return;

  const guarantee = lock.cosignerGuarantee;
  const basis = guarantee?.basis ?? lock.securitizationBasis!;
  const availableSatoshis = guarantee ? lock.fundedSatoshis - lock.fissionedSatoshis : lock.fundedSatoshis;
  const securitizedSatoshis =
    lock.fundedSatoshis === 0n ? basis.satoshis : bigIntMin(availableSatoshis, basis.satoshis);
  let coverageMicrogons = 0n;
  if (basis.satoshis > 0n) {
    if (guarantee) {
      coverageMicrogons = (guarantee.guaranteedMicrogons * securitizedSatoshis) / basis.satoshis;
    } else {
      coverageMicrogons = BitcoinLock.calculateSharedGuaranteeCoverage({
        fundedSatoshis: securitizedSatoshis,
        basisSatoshis: basis.satoshis,
        coverageMicrogons: lock.securitizationCoverageMicrogons!,
      });
    }
  }
  const [fingerprint, cosignHdIndex, claimHdIndex] = lock.vaultXpubSources;
  return {
    lockId,
    p2wshScriptHashHex: `0x0020${lock.utxoScriptPubkey.value.wscriptHash.replace('0x', '')}`,
    vaultId: lock.vaultId,
    ownerAccount: lock.ownerAccount,
    securitizedSatoshis,
    fundedSatoshis: lock.fundedSatoshis,
    fissionedSatoshis: lock.fissionedSatoshis,
    fundingUtxos: lock.fundingUtxos.map(([ref, satoshis]) => ({
      utxoRef: { txid: ref.txid, vout: ref.outputIndex },
      satoshis,
    })),
    microgonsAtTargetPerBtc: basis.microgonsAtTargetPerBtc,
    securitizationCoverageMicrogons: coverageMicrogons,
    securitizationTick: guarantee?.basis.tick ?? lock.securitizationTick!,
    cosignerGuarantee: guarantee,
    securitizationRatio: lock.securitizationRatio?.toNumber(),
    securityFees: lock.securityFees,
    couponFeesPaid: lock.couponPaidFees,
    vaultPubkey: lock.vaultPubkey,
    vaultClaimPubkey: lock.vaultClaimPubkey,
    ownerPubkey: lock.ownerPubkey,
    vaultXpubSources: { parentFingerprint: hexToU8a(fingerprint), cosignHdIndex, claimHdIndex },
    vaultClaimHeight: lock.vaultClaimHeight,
    openClaimHeight: lock.openClaimHeight,
    createdAtHeight: lock.createdAtHeight,
    createdAtArgonBlock: lock.createdAtArgonBlock,
    securitizationHoldExpirationBitcoinHeight: lock.securitizationHoldExpirationBitcoinHeight,
    isFlexible: lock.isFlexible,
    fundHoldExtensionsByBitcoinExpirationHeight: guarantee?.fundHoldExtensions ?? lock.fundHoldExtensions!,
  };
}

export async function getHistoricalBitcoinFundingUtxos(
  client: ArgonApi,
  lockId: number,
  historicalSatoshis: bigint,
): Promise<IBitcoinLockFundingUtxo[]> {
  if ('locksById' in client.query.bitcoinLocks) {
    const lock = await client.query.bitcoinLocks.locksById(lockId);
    return (lock?.fundingUtxos ?? []).map(([ref, satoshis]) => ({
      utxoRef: { txid: ref.txid, vout: ref.outputIndex },
      satoshis,
    }));
  }

  const ref =
    (await client.query.bitcoinUtxos.utxoIdToRef?.(lockId)) ??
    (await client.query.bitcoinUtxos.utxoIdToFundingUtxoRef?.(lockId));
  if (!ref) return [];
  return [{ utxoRef: { txid: ref.txid, vout: ref.outputIndex }, satoshis: historicalSatoshis }];
}

/** Validate the committed change while allowing other deposits in the same settlement block. */
export function readBitcoinReleaseChange(
  release: Pick<IBitcoinReleaseRecord, 'id' | 'expectedTransactionId' | 'changeSatoshis'>,
  fundingUtxos: readonly IBitcoinLockFundingUtxo[] | undefined,
): IBitcoinLockFundingUtxo {
  const { id, expectedTransactionId, changeSatoshis } = release;
  if (!expectedTransactionId) throw new Error(`Bitcoin release ${id} has no expected change transaction`);

  const utxoRef = { txid: expectedTransactionId, vout: 1 };
  if (fundingUtxos) {
    const change = fundingUtxos.find(
      output => output.utxoRef.txid === utxoRef.txid && output.utxoRef.vout === utxoRef.vout,
    );
    if (change?.satoshis !== changeSatoshis) {
      throw new Error(`Bitcoin release ${id} does not match its retained funding output`);
    }
  }

  return { utxoRef, satoshis: changeSatoshis };
}

// Summarize events for one lock in one Argon block, across historical event names.
// Cooperative returns use creation to verify the supplied block, and funding/compensation to reject unsafe removals.
export function summarizeBitcoinLockBlockEvents(blockEvents: RuntimeSystemEventRecord[], lockId: number) {
  const summary = { lockWasCreated: false, fundingWasAccepted: false, compensationWasPaid: false };
  for (const { event } of blockEvents) {
    const runtimeEvent = toRuntimeEvent(event);
    if (!runtimeEvent) continue;

    if (runtimeEvent.section === 'bitcoinLocks') {
      switch (runtimeEvent.method) {
        case 'BitcoinLockCreated':
          if ((runtimeEvent.data.lockId ?? runtimeEvent.data.utxoId) === lockId) summary.lockWasCreated = true;
          break;
        case 'UtxoFundedFromCandidate':
          if (runtimeEvent.data.utxoId === lockId) summary.fundingWasAccepted = true;
          break;
        case 'BitcoinCosignPastDue':
          if ((runtimeEvent.data.lockId ?? runtimeEvent.data.utxoId) !== lockId) break;
          if (runtimeEvent.data.compensationAmount > 0n) summary.compensationWasPaid = true;
          break;
      }
      continue;
    }

    if (runtimeEvent.section === 'bitcoinUtxos') {
      switch (runtimeEvent.method) {
        case 'UtxoDetected':
          if (runtimeEvent.data.lockId === lockId) summary.fundingWasAccepted = true;
          break;
        case 'UtxoVerified':
          if (runtimeEvent.data.utxoId === lockId) summary.fundingWasAccepted = true;
          break;
      }
    }
  }
  return summary;
}

export async function getHistoricalBitcoinPendingMints(client: ArgonApi, utxoId: number): Promise<bigint[]> {
  const mint = client.query.mint;
  const storage: Partial<typeof mint> = mint;
  if ('pendingMintIndicesByLockId' in storage && 'pendingBitcoinMintsByIndex' in storage) {
    const indices = (await mint.pendingMintIndicesByLockId(utxoId)) ?? [];
    const pending = await mint.pendingBitcoinMintsByIndex.multi(indices);
    return (pending ?? []).flatMap(entry => (entry ? [entry.remainingAmount] : []));
  }
  if ('pendingMintUtxoIdLookup' in storage && 'pendingMintUtxosByIndex' in storage) {
    const indices = (await mint.pendingMintUtxoIdLookup(utxoId)) ?? [];
    const pending = await mint.pendingMintUtxosByIndex.multi(indices.map(BigInt));
    return (pending ?? []).flatMap(entry => (entry ? [entry.remainingAmount] : []));
  }
  if ('pendingMintUtxos' in storage) {
    const pending = (await mint.pendingMintUtxos()) ?? [];
    return pending.filter(([id]) => id === BigInt(utxoId)).map(([, , amount]) => amount);
  }
  throw new Error('Bitcoin pending mint storage is unavailable at this historical block.');
}

export async function getHistoricalBitcoinReleaseRequest(
  client: ArgonApi,
  utxoId: number,
): Promise<IHistoricalBitcoinReleaseRequest | undefined> {
  const storage: Partial<ArgonApi['query']['bitcoinLocks']> = client.query.bitcoinLocks;
  if ('lockReleaseRequestsById' in storage) {
    const request = await client.query.bitcoinLocks.lockReleaseRequestsById(utxoId);
    if (!request) return;
    return { ...request, toScriptPubkey: u8aToHex(request.toScriptPubkey) };
  }

  const request = await client.query.bitcoinLocks.lockReleaseRequestsByUtxoId(utxoId);
  if (!request) return;

  const liquidRedemptionAmount = request.redemptionAmount ?? request.redemptionPrice;
  if (liquidRedemptionAmount === undefined) {
    throw new Error(`Bitcoin lock ${utxoId} release request does not contain its redemption amount`);
  }

  return {
    toScriptPubkey: u8aToHex(request.toScriptPubkey),
    bitcoinNetworkFee: request.bitcoinNetworkFee,
    liquidRedemptionAmount,
  };
}
