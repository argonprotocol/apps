import { PriceIndex } from '@argonprotocol/mainchain';
import { CosignScript, Transaction, type BitcoinNetwork } from '@argonprotocol/bitcoin';
import type {
  CurrentRuntimeQueries,
  LiveQueryRecord,
  RuntimeQueryResult,
  BitcoinUtxosBitcoinNetworkResultSpec100,
} from '@argonprotocol/runtime-client';
import type { HistoricalEvent } from '@argonprotocol/runtime-client/events';
import { toRuntimeEvent } from '@argonprotocol/runtime-client';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { sha256AsU8a } from '@polkadot/util-crypto';
import BigNumber from 'bignumber.js';
import type { BlockWatch, IBlockHeaderInfo } from './BlockWatch.js';
import type { BitcoinLockFeeCoupon } from './interfaces/IBitcoinLockCoupon.js';
import type { ArgonClient, ArgonCurrentQueryClient, ArgonQueryClient } from './MainchainClients.js';
import { TxResult, type RuntimeEvent } from './TxResult.js';
import { TxSubmitter } from './TxSubmitter.js';
import type { TxSigner } from './TxSigner.js';
import { bigIntMin, bigIntMax, bigNumberToBigInt } from './utils.js';
import { Vault } from './Vault.js';
import type { BitcoinFission, IBitcoinFission } from './BitcoinFission.js';
import type { PreviousRuntimeSpec } from './runtimeCompatibility.js';

export const SATS_PER_BTC = 100_000_000n;

const FixedU128BigNumber = BigNumber.clone({
  DECIMAL_PLACES: 18,
  ROUNDING_MODE: BigNumber.ROUND_HALF_DOWN,
});

export type BitcoinCosignerGuarantee = NonNullable<
  RuntimeQueryResult<CurrentRuntimeQueries['bitcoinLocks']['locksById']>
>['cosignerGuarantee'];

export interface IBitcoinGuaranteeQuote {
  satoshis: bigint;
  microgonsAtTargetPerBtc: bigint;
  currentCoverageMicrogons: bigint;
  replacementCoverageMicrogons: bigint;
  totalSecurityFee: bigint;
}

export interface IBitcoinFissionCreationQuote {
  fission: Pick<IBitcoinFission, 'satoshis' | 'microgonsAtTargetPerBtc' | 'liquidityPromised'>;
  maximumSatoshis: bigint;
  projectedVault: Vault;
  lockGuarantee?: IBitcoinGuaranteeQuote;
  fissionGuarantee?: IBitcoinGuaranteeQuote;
}
type UtxoRefInput = { txid: string; outputIndex: number };

type BitcoinLockInitializationTerms =
  | {
      feeCoupon: BitcoinLockFeeCoupon;
      microgonsAtTargetPerBtc: bigint;
    }
  | {
      feeCoupon?: undefined;
      microgonsAtTargetPerBtc?: bigint;
    };

export interface IBitcoinLockRollover {
  lock: BitcoinLock;
  successor: BitcoinLock;
  request: NonNullable<LiveQueryRecord<'bitcoinLocks', 'lockRolloverRequestsById'>>;
  acceptance: LiveQueryRecord<'bitcoinLocks', 'lockRolloverAcceptancesById'>;
  settlement: LiveQueryRecord<'bitcoinLocks', 'pendingLockRolloverSettlements'>;
}

export class BitcoinLock implements IBitcoinLock {
  public lockId: number;
  public p2wshScriptHashHex: string;
  public vaultId: number;
  public securitizedSatoshis: bigint;
  public microgonsAtTargetPerBtc: bigint;
  public securitizationCoverageMicrogons: bigint;
  public securitizationCollateralMicrogons?: bigint;
  public securitizationTick: number;
  public fundedSatoshis: bigint;
  public fundingUtxos: IBitcoinLockFundingUtxo[];
  public fissionedSatoshis: bigint;
  public ownerAccount: string;
  public securitizationRatio?: number;
  public readonly cosignerGuarantee?: BitcoinCosignerGuarantee;
  public securityFees: bigint;
  public couponFeesPaid: bigint;
  public vaultPubkey: string;
  public vaultClaimPubkey: string;
  public ownerPubkey: string;
  public vaultXpubSources: {
    parentFingerprint: Uint8Array;
    cosignHdIndex: number;
    claimHdIndex: number;
  };
  public vaultClaimHeight: number;
  public openClaimHeight: number;
  public createdAtHeight: number;
  public securitizationHoldExpirationBitcoinHeight: number | null;
  public isFlexible: boolean;
  public fundHoldExtensionsByBitcoinExpirationHeight: Record<number, bigint>;
  public createdAtArgonBlock: number;

  constructor(data: IBitcoinLock) {
    this.lockId = data.lockId;
    this.p2wshScriptHashHex = data.p2wshScriptHashHex;
    this.vaultId = data.vaultId;
    this.securitizedSatoshis = data.securitizedSatoshis;
    this.microgonsAtTargetPerBtc = data.microgonsAtTargetPerBtc;
    this.securitizationCoverageMicrogons = data.securitizationCoverageMicrogons;
    this.securitizationCollateralMicrogons = data.securitizationCollateralMicrogons;
    this.securitizationTick = data.securitizationTick;
    this.fundedSatoshis = data.fundedSatoshis;
    this.fundingUtxos = data.fundingUtxos;
    this.fissionedSatoshis = data.fissionedSatoshis;
    this.ownerAccount = data.ownerAccount;
    this.securitizationRatio = data.securitizationRatio;
    this.cosignerGuarantee = data.cosignerGuarantee;
    this.securityFees = data.securityFees;
    this.couponFeesPaid = data.couponFeesPaid;
    this.vaultPubkey = data.vaultPubkey;
    this.vaultClaimPubkey = data.vaultClaimPubkey;
    this.ownerPubkey = data.ownerPubkey;
    this.vaultXpubSources = data.vaultXpubSources;
    this.vaultClaimHeight = data.vaultClaimHeight;
    this.openClaimHeight = data.openClaimHeight;
    this.createdAtHeight = data.createdAtHeight;
    this.securitizationHoldExpirationBitcoinHeight = data.securitizationHoldExpirationBitcoinHeight;
    this.isFlexible = data.isFlexible;
    this.fundHoldExtensionsByBitcoinExpirationHeight = data.fundHoldExtensionsByBitcoinExpirationHeight;
    this.createdAtArgonBlock = data.createdAtArgonBlock;
  }

  public get isFunded(): boolean {
    return this.fundedSatoshis > 0n;
  }

  public static async get(client: ArgonCurrentQueryClient, lockId: number): Promise<BitcoinLock | undefined> {
    const lock = await client.query.bitcoinLocks.locksById(lockId);
    if (!lock) return;

    return BitcoinLock.fromRuntime(lockId, lock);
  }

  public static async getMany(
    client: ArgonCurrentQueryClient,
    lockIds: number[],
  ): Promise<(BitcoinLock | undefined)[]> {
    const locks = await client.query.bitcoinLocks.locksById.multi(lockIds);
    return (locks ?? []).map((lock, index) => {
      if (!lock) return;
      return BitcoinLock.fromRuntime(lockIds[index], lock);
    });
  }

  public static hasRolloverState(client: ArgonCurrentQueryClient): boolean {
    const queries = client.query?.bitcoinLocks;
    return !!queries && 'lockRolloverRequestsById' in queries && 'lockRolloverAcceptancesById' in queries;
  }

  public static async getRollovers({
    client,
    vaultId,
    lockIds,
  }: {
    client: ArgonCurrentQueryClient;
    vaultId: number;
    lockIds?: number[];
  }): Promise<IBitcoinLockRollover[]> {
    const queries = client.query.bitcoinLocks;
    if (!queries || !('lockRolloverRequestsById' in queries) || !('lockRolloverAcceptancesById' in queries)) return [];
    lockIds ??= (await queries.lockIdsByVaultId.keys(vaultId)).map(key => key.args[1]);
    if (!lockIds.length) return [];

    const [requests, acceptances] = await Promise.all([
      queries.lockRolloverRequestsById.multi(lockIds),
      queries.lockRolloverAcceptancesById.multi(lockIds),
    ]);
    const pending = lockIds.flatMap((lockId, index) => {
      const acceptance = acceptances?.[index] ?? null;
      // A fee update may coexist with an earlier accepted transaction. Only accepted state permits signing.
      const request = requests?.[index] ?? acceptance?.request;
      if (!request) return [];
      return [{ lockId, request, acceptance }];
    });
    if (!pending.length) return [];

    const [locks, successors, settlements] = await Promise.all([
      BitcoinLock.getMany(
        client,
        pending.map(entry => entry.lockId),
      ),
      BitcoinLock.getMany(
        client,
        pending.map(entry => entry.request.successorLockId),
      ),
      queries.pendingLockRolloverSettlements.multi(pending.map(entry => entry.lockId)),
    ]);
    return pending.map((entry, index) => {
      const lock = locks[index];
      const successor = successors[index];
      if (!lock || !successor || lock.vaultId !== vaultId || successor.vaultId !== vaultId) {
        throw new Error(`Renewal for Bitcoin Lock ${entry.lockId} is unavailable. Refresh and retry.`);
      }
      return {
        lock,
        successor,
        request: entry.request,
        acceptance: entry.acceptance,
        settlement: settlements?.[index] ?? null,
      };
    });
  }

  public static createRolloverCosignTx({
    client,
    lockId,
    expectedTransactionId,
  }: {
    client: ArgonClient;
    lockId: number;
    expectedTransactionId: string;
  }) {
    const calls = client.tx.bitcoinLocks as
      | ArgonClient['tx']['bitcoinLocks']
      | PreviousRuntimeSpec.Transactions<'promise'>['bitcoinLocks'];
    if (!('cosignRollover' in calls)) throw new Error('This network must be upgraded before Bitcoin locks can renew.');
    return calls.cosignRollover(lockId, expectedTransactionId);
  }

  public static createRolloverRequestTx({
    client,
    lockId,
    quote,
    ownerSignatures,
  }: {
    client: ArgonClient;
    lockId: number;
    quote: Pick<
      ReturnType<typeof BitcoinLock.quoteRollover>,
      'vaultClaimHeight' | 'bitcoinNetworkFee' | 'microgonsAtTargetPerBtc' | 'redemptionAmount'
    >;
    ownerSignatures: Uint8Array[];
  }) {
    const calls = client.tx.bitcoinLocks as
      | ArgonClient['tx']['bitcoinLocks']
      | PreviousRuntimeSpec.Transactions<'promise'>['bitcoinLocks'];
    if (!('requestRollover' in calls)) throw new Error('This network must be upgraded before Bitcoin locks can renew.');
    return calls.requestRollover(
      lockId,
      quote.vaultClaimHeight,
      quote.bitcoinNetworkFee,
      quote.microgonsAtTargetPerBtc,
      quote.redemptionAmount,
      ownerSignatures.map(signature => u8aToHex(signature)),
    );
  }

  /** Supply the Lock, Fissions, prices and constants from the same finalized snapshot. */
  public static quoteRollover(args: {
    lock: BitcoinLock;
    lockFissions: readonly Pick<BitcoinFission, 'fissionId' | 'liquidId' | 'satoshis' | 'microgonsAtTargetPerBtc'>[];
    repaymentRestrictions: Awaited<ReturnType<typeof BitcoinFission.getRepaymentRestrictions>> | undefined;
    currentBitcoinHeight: number;
    consts: {
      vaults: Pick<ArgonCurrentQueryClient['consts']['vaults'], 'bitcoinLockDurationBlocks'>;
      bitcoinLocks: Pick<ArgonCurrentQueryClient['consts']['bitcoinLocks'], 'lockReclamationBlocks'>;
    };
    minimumSatoshis: bigint;
    network: BitcoinNetwork;
    feeRatePerSatVb: bigint;
    priceIndex: PriceIndex;
    microgonsAtTargetPerBtc: bigint;
  }) {
    const {
      lock,
      lockFissions,
      repaymentRestrictions,
      currentBitcoinHeight,
      consts,
      minimumSatoshis,
      network,
      feeRatePerSatVb,
      priceIndex,
      microgonsAtTargetPerBtc,
    } = args;
    if (!lock.fundingUtxos.length) throw new Error('This Bitcoin lock has no confirmed funding to renew.');
    if (feeRatePerSatVb <= 0n) throw new Error('The Bitcoin fee rate must be positive.');

    const vaultClaimHeight = currentBitcoinHeight + consts.vaults.bitcoinLockDurationBlocks;
    const openClaimHeight = vaultClaimHeight + consts.bitcoinLocks.lockReclamationBlocks;
    const successorScript = new CosignScript(
      { ...lock, createdAtHeight: currentBitcoinHeight, vaultClaimHeight, openClaimHeight },
      network,
    ).calculateScriptPubkey();
    const script = new CosignScript(lock, network);
    const bitcoinNetworkFee = script.calculateFee(feeRatePerSatVb, lock.fundingUtxos.length, successorScript, false);
    if (lock.fundedSatoshis - bitcoinNetworkFee < minimumSatoshis)
      throw new Error('The Bitcoin remaining after the network fee is below the minimum lock amount.');

    const psbt = script.getCosignPsbt({
      utxos: lock.fundingUtxos,
      releaseRequest: {
        toScriptPubkey: successorScript,
        destinationSatoshis: lock.fundedSatoshis - bitcoinNetworkFee,
        changeSatoshis: 0n,
        bitcoinNetworkFee,
      },
    });
    for (let index = 0; index < psbt.inputsLength; index += 1) {
      psbt.updateInput(index, { sequence: 0xfffffffd });
    }

    // Native repayment visits FissionIdsByLockId in ascending order and applies each Fission's price cap.
    let remainingSatoshis = bigIntMin(bitcoinNetworkFee, lock.fissionedSatoshis);
    let redemptionAmount = 0n;
    for (const fission of lockFissions.toSorted((a, b) => a.fissionId - b.fissionId)) {
      if (remainingSatoshis === 0n) break;
      if (!repaymentRestrictions)
        throw new Error('Refresh this lock’s repayment reservations before quoting renewal fees.');
      if (repaymentRestrictions.reservedFissionIds.has(fission.fissionId)) continue;
      if (repaymentRestrictions.blockedRepaymentLiquidIds.has(fission.liquidId)) {
        throw new Error('A Stabilizer Buy must finish repaying this Liquid before its Bitcoin can fund renewal fees.');
      }
      const satoshis = bigIntMin(remainingSatoshis, fission.satoshis);
      redemptionAmount += BitcoinLock.calculateRedemptionAmount(
        priceIndex,
        (satoshis * microgonsAtTargetPerBtc) / SATS_PER_BTC,
        (satoshis * fission.microgonsAtTargetPerBtc) / SATS_PER_BTC,
      );
      remainingSatoshis -= satoshis;
    }
    if (remainingSatoshis > 0n)
      throw new Error('This lock does not have enough unreserved Liquid backing to fund renewal fees.');

    return {
      currentVaultClaimHeight: lock.vaultClaimHeight,
      vaultClaimHeight,
      openClaimHeight,
      psbt,
      bitcoinNetworkFee,
      microgonsAtTargetPerBtc,
      redemptionAmount,
    };
  }

  public static createRolloverPsbt({
    lock,
    successor,
    request,
    network,
  }: Pick<IBitcoinLockRollover, 'lock' | 'successor' | 'request'> & { network: BitcoinNetwork }) {
    const script = new CosignScript(lock, network);
    const psbt = script.getCosignPsbt({
      utxos: lock.fundingUtxos,
      releaseRequest: {
        toScriptPubkey: successor.p2wshScriptHashHex,
        destinationSatoshis: lock.fundedSatoshis - request.bitcoinNetworkFee,
        changeSatoshis: 0n,
        bitcoinNetworkFee: request.bitcoinNetworkFee,
      },
    });
    for (let index = 0; index < psbt.inputsLength; index += 1) {
      psbt.updateInput(index, { sequence: 0xfffffffd });
    }
    if (u8aToHex(sha256AsU8a(sha256AsU8a(psbt.unsignedTx))) !== request.expectedTransactionId) {
      throw new Error(`Bitcoin Lock ${lock.lockId} renewal does not match its approved transaction.`);
    }
    return psbt;
  }

  public static isRolloverFunding(
    unsignedBitcoinTransaction: string,
    fundingUtxos: IBitcoinLockFundingUtxo[],
  ): boolean {
    const approved = Transaction.fromRaw(hexToU8a(unsignedBitcoinTransaction));
    return fundingUtxos.some(({ utxoRef, satoshis }) => {
      if (utxoRef.vout !== 0) return false;
      // Mainchain accepts fee replacements with the same inputs and successor script.
      approved.updateOutput(0, { amount: satoshis });
      return u8aToHex(sha256AsU8a(sha256AsU8a(approved.unsignedTx))) === utxoRef.txid;
    });
  }

  public static quoteFissionCreation(args: {
    lockId: number;
    lock: NonNullable<LiveQueryRecord<'bitcoinLocks', 'locksById'>>;
    satoshis: bigint;
    vault: Vault;
    priceIndex: PriceIndex;
    microgonsAtTargetPerBtc: bigint;
    eligibleRates: NonNullable<LiveQueryRecord<'bitcoinLocks', 'microgonPerBtcHistory'>>;
    lockFissions: readonly BitcoinFission[];
    currentBitcoinHeight: number;
    runtimeSpecVersion: number;
  }): IBitcoinFissionCreationQuote | { error: string; maximumSatoshis?: bigint } {
    const { lockId, lock: runtimeLock, ...quoteArgs } = args;
    const lock = BitcoinLock.fromRuntime(lockId, runtimeLock);

    const {
      satoshis: requestedSatoshis,
      vault,
      priceIndex,
      microgonsAtTargetPerBtc,
      currentBitcoinHeight,
      runtimeSpecVersion,
    } = quoteArgs;
    const availableCollateral = vault.availableSecuritizationSpace(lock.ownerAccount, lock.isFlexible);
    const availableSatoshis = bigIntMax(lock.fundedSatoshis - lock.fissionedSatoshis, 0n);
    const fitsVaultCapacity = (amount: bigint) => {
      const coverage = BitcoinLock.calculateLiquidityPromised({
        priceIndex,
        satoshis: amount,
        microgonsAtTargetPerBtc,
      });
      return coverage <= lock.transferredFissionCoverage(amount, runtimeSpecVersion) + availableCollateral;
    };
    let maximumSatoshis = BitcoinLock.maximumSatoshisWithinVaultCapacity(availableSatoshis, fitsVaultCapacity);
    let satoshis = bigIntMin(requestedSatoshis, availableSatoshis);
    if (fitsVaultCapacity(satoshis)) {
      // Integer rounding can leave affordable amounts beyond the searched limit.
      maximumSatoshis = bigIntMax(maximumSatoshis, satoshis);
    } else if (satoshis > maximumSatoshis) {
      satoshis = maximumSatoshis;
    }

    const liquidityPromised = BitcoinLock.calculateLiquidityPromised({ priceIndex, satoshis, microgonsAtTargetPerBtc });
    const currentCoverageMicrogons = lock.transferredFissionCoverage(satoshis, runtimeSpecVersion);
    const additionalCollateral = bigIntMax(liquidityPromised - currentCoverageMicrogons, 0n);
    if (additionalCollateral > availableCollateral) {
      return {
        error:
          'This amount needs more securitization than is available. Choose Max to use the existing Bitcoin guarantee.',
        maximumSatoshis,
      };
    }
    const projectedVault = Object.assign(Object.create(Vault.prototype) as Vault, vault);
    projectedVault.securitizationLocked += additionalCollateral;
    if (lock.isFlexible) projectedVault.flexibleSecuritizationLocked += additionalCollateral;

    return {
      fission: { satoshis, microgonsAtTargetPerBtc, liquidityPromised },
      maximumSatoshis,
      projectedVault,
      fissionGuarantee: {
        satoshis,
        microgonsAtTargetPerBtc,
        currentCoverageMicrogons,
        replacementCoverageMicrogons: liquidityPromised,
        totalSecurityFee: BitcoinLock.calculateResecuritizationFee({
          vault,
          currentCoverageMicrogons,
          replacementCoverageMicrogons: liquidityPromised,
          currentBitcoinHeight,
          createdAtBitcoinHeight: lock.createdAtHeight,
          vaultClaimBitcoinHeight: lock.vaultClaimHeight,
        }),
      },
    };
  }

  public static calculateResecuritizationCapacity(args: {
    lockId: number;
    lock: NonNullable<LiveQueryRecord<'bitcoinLocks', 'locksById'>>;
    vault: Vault;
    securitizedSatoshis: bigint;
    replacementCoverageMicrogons: bigint;
  }) {
    const { lockId, lock: runtimeLock, vault, securitizedSatoshis, replacementCoverageMicrogons } = args;
    const lock = BitcoinLock.fromRuntime(lockId, runtimeLock);
    const projectedVault = Object.assign(Object.create(Vault.prototype) as Vault, vault);
    projectedVault.securitizationLocked -= lock.securitizationCollateralMicrogons!;
    if (lock.isFlexible) {
      projectedVault.flexibleSecuritizationLocked -= lock.securitizationCoverageMicrogons;
    }

    const availableCollateral = projectedVault.availableSecuritizationSpace(lock.ownerAccount, lock.isFlexible);
    const replacementCollateral = replacementCoverageMicrogons;
    const canAfford = replacementCollateral <= availableCollateral;
    projectedVault.securitizationLocked += replacementCollateral;
    if (lock.isFlexible) {
      const fundedCoverage = BitcoinLock.calculateSharedGuaranteeCoverage({
        fundedSatoshis: lock.fundedSatoshis,
        basisSatoshis: securitizedSatoshis,
        coverageMicrogons: replacementCoverageMicrogons,
      });
      projectedVault.flexibleSecuritizationLocked += fundedCoverage;
    }
    return { canAfford, projectedVault };
  }

  public static readLockGuaranteePayment(events: readonly HistoricalEvent[], lockId: number, ownerAccount: string) {
    let completion: HistoricalEvent | undefined;
    let netSecurityFee = 0n;
    for (const [eventIndex, event] of events.entries()) {
      if (event.section !== 'bitcoinLocks') continue;
      if (
        event.method !== 'BitcoinLockCreated' &&
        event.method !== 'BitcoinLockResecuritized' &&
        event.method !== 'BitcoinLockGuaranteeSet'
      )
        continue;
      if (event.data.lockId !== lockId) continue;

      completion = event;
      netSecurityFee += readBitcoinGuaranteeFee(events, eventIndex, ownerAccount);
    }
    if (!completion) return;
    if (completion.method === 'BitcoinLockGuaranteeSet') {
      return { netSecurityFee, securitizedSatoshis: completion.data.securitizationBasis.satoshis };
    }
    return { netSecurityFee };
  }

  public static async idsByOwner(client: ArgonQueryClient, ownerAccount: string): Promise<number[]> {
    const keys = await client.query.bitcoinLocks.lockIdsByOwnerAccount.keys(ownerAccount);
    return [...new Set((keys ?? []).map(key => key.args[1]))];
  }

  public static async getFundingUtxoRefs(
    client: ArgonQueryClient,
    lockId: number,
  ): Promise<{ txid: string; vout: number }[]> {
    const refs = await client.query.bitcoinUtxos.utxoRefsByLockId(lockId);
    return (refs ?? []).map(ref => ({ txid: ref.txid, vout: ref.outputIndex }));
  }

  public static async getReleaseRequest(
    client: ArgonQueryClient,
    lockId: number,
  ): Promise<IReleaseRequestDetails | undefined> {
    const request = await client.query.bitcoinLocks.lockReleaseRequestsById(lockId);
    if (!request) return;

    return {
      ...request,
      toScriptPubkey: u8aToHex(request.toScriptPubkey),
    };
  }

  public static async findVaultCosignatures(
    blockWatch: BlockWatch,
    lockId: number,
    releaseNumber: number,
  ): Promise<{ blockHeight: number; signatures: Uint8Array[] } | undefined> {
    const finalizedClient = await blockWatch.getFinalizedApi();
    let releaseHeight = await finalizedClient.query.bitcoinLocks.lockReleaseCosignHeightById(lockId);
    if (releaseHeight === null) return;
    let releaseBlock: IBlockHeaderInfo | undefined;

    while (releaseHeight.releaseNumber > releaseNumber) {
      if (releaseHeight.previousCosignHeight === null) return;
      const previousBlock = await blockWatch.getHeaderByBlockNumber(releaseHeight.previousCosignHeight);
      const previousClient = await blockWatch.getApi(previousBlock);
      const previousReleaseHeight = await previousClient.query.bitcoinLocks.lockReleaseCosignHeightById(lockId);
      if (!previousReleaseHeight || typeof previousReleaseHeight === 'number') return;
      releaseHeight = previousReleaseHeight;
      releaseBlock = previousBlock;
    }

    if (releaseHeight.releaseNumber !== releaseNumber) return;

    const blockHeight = releaseHeight.cosignHeight;
    const block = releaseBlock ?? (await blockWatch.getHeaderByBlockNumber(blockHeight));
    const blockEvents = await blockWatch.getEvents(block);
    for (const { event } of blockEvents) {
      const runtimeEvent = toRuntimeEvent(event);
      if (runtimeEvent?.section !== 'bitcoinLocks' || runtimeEvent.method !== 'BitcoinUtxoCosigned') continue;

      const { signatures } = runtimeEvent.data;
      if (runtimeEvent.data.lockId !== lockId || runtimeEvent.data.releaseNumber !== releaseNumber) continue;
      if (!signatures?.length) continue;

      return {
        blockHeight,
        signatures: [...signatures],
      };
    }
  }

  public static createReleaseTx(args: {
    client: ArgonClient;
    lockId: number;
    toScriptPubkey: string;
    destinationSatoshis: bigint;
    bitcoinNetworkFee: bigint;
  }) {
    const { client, lockId, toScriptPubkey, destinationSatoshis, bitcoinNetworkFee } = args;
    assertHexScriptPubkey(toScriptPubkey);
    return client.tx.bitcoinLocks.requestRelease(lockId, toScriptPubkey, destinationSatoshis, bitcoinNetworkFee);
  }

  public static createOrphanedReleaseTx(args: {
    client: ArgonClient;
    utxoRef: UtxoRefInput;
    toScriptPubkey: string;
    bitcoinNetworkFee: bigint;
  }) {
    const { client, utxoRef, toScriptPubkey, bitcoinNetworkFee } = args;
    assertHexScriptPubkey(toScriptPubkey);
    return client.tx.bitcoinLocks.requestOrphanedUtxoRelease(utxoRef, toScriptPubkey, bitcoinNetworkFee);
  }

  public static createReleaseCosignTx(args: { client: ArgonClient; lockId: number; vaultSignatureHexes: string[] }) {
    const { client, lockId, vaultSignatureHexes } = args;
    return client.tx.bitcoinLocks.cosignRelease(lockId, vaultSignatureHexes);
  }

  public static createOrphanedReleaseCosignTx(args: {
    client: ArgonClient;
    ownerAccount: string;
    utxoRef: UtxoRefInput;
    vaultSignatureHex: string;
  }) {
    const { client, ownerAccount, utxoRef, vaultSignatureHex } = args;
    return client.tx.bitcoinLocks.cosignOrphanedUtxoRelease(ownerAccount, utxoRef, vaultSignatureHex);
  }

  public static createSetFlexibleTx(args: { client: ArgonClient; lockId: number; isFlexible: boolean }) {
    const { client, lockId, isFlexible } = args;
    return client.tx.bitcoinLocks.setFlexible(lockId, isFlexible);
  }

  public static createResecuritizeTx(args: {
    client: ArgonClient;
    lockId: number;
    securitizedSatoshis: bigint;
    microgonsAtTargetPerBtc: bigint;
    feeCoupon?: BitcoinLockFeeCoupon;
  }) {
    const { client, lockId, securitizedSatoshis, microgonsAtTargetPerBtc, feeCoupon } = args;
    return client.tx.bitcoinLocks.setGuarantee(lockId, securitizedSatoshis, {
      microgonsAtTargetPerBtc,
      feeCoupon: feeCoupon ?? null,
    });
  }

  public static calculateResecuritizationFee(args: {
    vault: Pick<Vault, 'terms'>;
    currentCoverageMicrogons: bigint;
    replacementCoverageMicrogons: bigint;
    createdAtBitcoinHeight: number;
    vaultClaimBitcoinHeight: number;
    currentBitcoinHeight: number;
  }): bigint {
    const {
      vault,
      currentCoverageMicrogons,
      replacementCoverageMicrogons,
      createdAtBitcoinHeight,
      vaultClaimBitcoinHeight,
      currentBitcoinHeight,
    } = args;
    const additionalCoverageMicrogons =
      replacementCoverageMicrogons > currentCoverageMicrogons
        ? replacementCoverageMicrogons - currentCoverageMicrogons
        : 0n;
    if (additionalCoverageMicrogons === 0n) return 0n;

    const fullTerm = Math.max(vaultClaimBitcoinHeight - createdAtBitcoinHeight, 1);
    const elapsedBlocks = Math.max(currentBitcoinHeight - createdAtBitcoinHeight, 0);
    const remainingBlocks = Math.max(fullTerm - elapsedBlocks, 0);
    const remainingTerm = new FixedU128BigNumber(remainingBlocks).dividedBy(fullTerm);
    const variableFee = vault.terms.bitcoinAnnualPercentRate
      .multipliedBy(remainingTerm)
      .decimalPlaces(18, BigNumber.ROUND_DOWN)
      .multipliedBy(additionalCoverageMicrogons.toString())
      .integerValue(BigNumber.ROUND_DOWN);
    return BigInt(variableFee.toFixed(0)) + vault.terms.bitcoinBaseFee;
  }

  public static async getConfig(client: ArgonQueryClient): Promise<IBitcoinLockConfig> {
    const [bitcoinNetwork, ticker, miningConfig] = await Promise.all([
      client.query.bitcoinUtxos.bitcoinNetwork(),
      client.query.ticks.genesisTicker(),
      client.query.miningSlot.miningConfig(),
    ]);
    const ticksPerFrame =
      'ticksBetweenSlots' in miningConfig ? miningConfig.ticksBetweenSlots : miningConfig.blocksBetweenSlots;
    if (ticksPerFrame === undefined) throw new Error('Runtime mining configuration has no frame duration');
    return {
      lockReleaseCosignDeadlineFrames: client.consts.bitcoinLocks.lockReleaseCosignDeadlineFrames,
      securitizationHoldBlocks: client.consts.bitcoinLocks.securitizationHoldBlocks,
      ticksPerBitcoinBlock: client.consts.bitcoinLocks.ticksPerBitcoinBlock,
      ticksPerFrame,
      tickDurationMillis: ticker.tickDurationMillis,
      bitcoinNetwork,
    };
  }

  public static hasRepaymentWindow(args: {
    lock: Pick<IBitcoinLock, 'vaultClaimHeight'>;
    currentBitcoinHeight: number;
    holdFrames: number;
    config: IBitcoinLockConfig;
  }): boolean {
    const { lock, currentBitcoinHeight, holdFrames, config } = args;
    const requiredTicks = BigInt(holdFrames + config.lockReleaseCosignDeadlineFrames) * BigInt(config.ticksPerFrame);
    const remainingTicks =
      BigInt(Math.max(lock.vaultClaimHeight - currentBitcoinHeight, 0)) * config.ticksPerBitcoinBlock;
    return requiredTicks < remainingTicks;
  }

  public static async createInitializeTx(
    args: {
      client: ArgonClient;
      vault: Vault;
      priceIndex: PriceIndex;
      ownerBitcoinPubkey: Uint8Array;
      satoshis: bigint;
      txSigner: TxSigner;
      tip?: bigint;
    } & BitcoinLockInitializationTerms,
  ) {
    const {
      vault,
      priceIndex,
      txSigner,
      satoshis,
      tip = 0n,
      ownerBitcoinPubkey,
      client,
      microgonsAtTargetPerBtc,
      feeCoupon,
    } = args;
    if (ownerBitcoinPubkey.length !== 33) {
      throw new Error(
        `Invalid Bitcoin key length: ${ownerBitcoinPubkey.length}. Must be a compressed pubkey (33 bytes).`,
      );
    }
    if (feeCoupon && microgonsAtTargetPerBtc === undefined) {
      throw new Error('microgonsAtTargetPerBtc is required when feeCoupon is provided');
    }

    const options =
      microgonsAtTargetPerBtc === undefined
        ? null
        : {
            microgonsAtTargetPerBtc,
            feeCoupon: feeCoupon ?? null,
          };
    const tx = client.tx.bitcoinLocks.createReceiveAddress(vault.vaultId, satoshis, ownerBitcoinPubkey, options);
    const submitter = new TxSubmitter(client, tx, txSigner);
    const isVaultOwner = txSigner.address === vault.operatorAccountId;
    let securityFee = 0n;
    if (!isVaultOwner) {
      const unlockAmount = this.calculateLiquidityPromised({ priceIndex, satoshis, microgonsAtTargetPerBtc });
      const fullSecurityFee = vault.calculateBitcoinFee(unlockAmount);
      securityFee = fullSecurityFee - (feeCoupon?.feeDiscount ?? 0n);
      if (securityFee < 0n) {
        securityFee = 0n;
      }
    }

    const { canAfford, availableBalance, txFee } = await submitter.canAfford({
      tip,
      unavailableBalance: securityFee,
      includeExistentialDeposit: true,
    });
    return {
      tx,
      securityFee,
      canAfford,
      availableBalance,
      txFeePlusTip: txFee + tip,
    };
  }

  public static async getBitcoinLockFromTxResult(
    client: ArgonCurrentQueryClient,
    txResult: TxResult,
  ): Promise<{
    lock: BitcoinLock;
    createdAtHeight: number;
  }> {
    await txResult.waitForFinalizedBlock;
    const blockHeight = txResult.blockNumber!;
    const lockId = (await this.getLockIdFromEvents(txResult.events)) ?? 0;
    if (lockId === 0) {
      throw new Error('Bitcoin lock creation failed, no lock ID found in transaction events');
    }
    const lock = await this.get(client, lockId);
    if (!lock) {
      throw new Error(`Lock with ID ${lockId} not found after initialization`);
    }
    return { lock, createdAtHeight: blockHeight };
  }

  public static calculateRedemptionAmountFromSatoshis(
    priceIndex: PriceIndex,
    satoshis: bigint,
    lockedTargetPrice?: bigint,
  ): bigint {
    const btcMicrogonsAtTarget = priceIndex.getSatoshiPriceInTargetMicrogons(satoshis);
    return this.calculateRedemptionAmount(priceIndex, btcMicrogonsAtTarget, lockedTargetPrice);
  }

  public static calculateLiquidityPromised(args: {
    priceIndex: PriceIndex;
    satoshis: bigint;
    microgonsAtTargetPerBtc?: bigint;
  }): bigint {
    const { priceIndex, satoshis, microgonsAtTargetPerBtc } = args;
    const btcValueInMicrogons =
      microgonsAtTargetPerBtc === undefined
        ? priceIndex.getSatoshiPriceInTargetMicrogons(satoshis)
        : (satoshis * microgonsAtTargetPerBtc) / SATS_PER_BTC;
    return this.calculateRedemptionAmount(priceIndex, btcValueInMicrogons);
  }

  public static calculateRedemptionAmount(
    priceIndex: PriceIndex,
    btcMicrogonsAtTarget: bigint,
    maxMicrogonsAtTarget?: bigint,
  ): bigint {
    let price = btcMicrogonsAtTarget;
    if (maxMicrogonsAtTarget !== undefined && maxMicrogonsAtTarget < btcMicrogonsAtTarget) {
      price = maxMicrogonsAtTarget;
    }

    const multiplierBn = this.calculateRedemptionRate(priceIndex.rValue);
    return BigInt(new BigNumber(price.toString()).times(multiplierBn).integerValue(BigNumber.ROUND_DOWN).toFixed(0));
  }

  public static satoshisRequiredForRedemptionAmount(
    priceIndex: PriceIndex,
    redemptionAmount: bigint,
    microgonsAtTargetPerBtc?: bigint,
  ): bigint {
    if (redemptionAmount <= 0n) return 0n;

    const multiplierBn = this.calculateRedemptionRate(priceIndex.rValue);
    const targetMicrogonsPerBtc = microgonsAtTargetPerBtc ?? priceIndex.getSatoshiPriceInTargetMicrogons(SATS_PER_BTC);
    let requiredTargetMicrogons = BigInt(
      new BigNumber(redemptionAmount.toString()).div(multiplierBn).integerValue(BigNumber.ROUND_CEIL).toFixed(0),
    );

    while (this.calculateRedemptionAmount(priceIndex, requiredTargetMicrogons) < redemptionAmount) {
      requiredTargetMicrogons += 1n;
    }

    let satoshis = (requiredTargetMicrogons * SATS_PER_BTC + targetMicrogonsPerBtc - 1n) / targetMicrogonsPerBtc;
    const coverageForSatoshis = (amount: bigint) =>
      this.calculateLiquidityPromised({ priceIndex, satoshis: amount, microgonsAtTargetPerBtc });

    while (coverageForSatoshis(satoshis) < redemptionAmount) {
      satoshis += 1n;
    }
    while (satoshis > 0n && coverageForSatoshis(satoshis - 1n) >= redemptionAmount) {
      satoshis -= 1n;
    }

    return satoshis;
  }

  public static calculateRedemptionRate(r: BigNumber): BigNumber {
    // Match native FixedU128 truncation at each multiplication and division.
    r = r.decimalPlaces(18, BigNumber.ROUND_DOWN);
    if (r.gte(1)) return new BigNumber(1);

    if (r.gte(0.9)) {
      const squaredR = r.pow(2).decimalPlaces(18, BigNumber.ROUND_DOWN);
      return squaredR.times(20).minus(r.times(38)).plus(19);
    }

    if (r.gte(0.01)) {
      const numerator = r.times('0.5618').decimalPlaces(18, BigNumber.ROUND_DOWN).plus('0.3944');
      return numerator.shiftedBy(18).dividedToIntegerBy(r).shiftedBy(-18);
    }

    const inverseR = new BigNumber(1).shiftedBy(18).dividedToIntegerBy(r).shiftedBy(-18);
    const factor = r.times('0.576').decimalPlaces(18, BigNumber.ROUND_DOWN).plus('0.4');
    return inverseR.times(factor).decimalPlaces(18, BigNumber.ROUND_DOWN);
  }

  /** Keep the observed R with the cheapest redemption quote; zero marks have no quote. */
  public static getBestRedemptionRValue(current: BigNumber, observed: BigNumber): BigNumber {
    if (!observed.gt(0)) return current;
    if (!current.gt(0)) return observed;

    const currentRate = this.calculateRedemptionRate(current);
    const observedRate = this.calculateRedemptionRate(observed);
    if (observedRate.lt(currentRate)) return observed;
    return current;
  }

  private static async getLockIdFromEvents(events: RuntimeEvent[]) {
    for (const event of events) {
      if (event.section === 'bitcoinLocks' && event.method === 'BitcoinLockCreated') return event.data.lockId;
    }
    return undefined;
  }

  public static fromRuntime(
    lockId: number,
    lock: NonNullable<LiveQueryRecord<'bitcoinLocks', 'locksById'>>,
  ): BitcoinLock {
    const wscriptHash = lock.utxoScriptPubkey.value.wscriptHash.replace('0x', '');
    const [fingerprint, cosignHdIndex, claimHdIndex] = lock.vaultXpubSources;
    const guarantee = lock.cosignerGuarantee;
    const collateralMicrogons = guarantee.guaranteedMicrogons;
    const availableSatoshis = lock.fundedSatoshis - lock.fissionedSatoshis;

    const { basis, guaranteedMicrogons, fundHoldExtensions } = guarantee;
    const securitizedSatoshis =
      lock.fundedSatoshis === 0n ? basis.satoshis : bigIntMin(availableSatoshis, basis.satoshis);
    let fundedCoverageMicrogons = 0n;
    if (basis.satoshis > 0n) {
      fundedCoverageMicrogons = (guaranteedMicrogons * securitizedSatoshis) / basis.satoshis;
    }

    return new BitcoinLock({
      lockId,
      p2wshScriptHashHex: `0x0020${wscriptHash}`,
      vaultId: lock.vaultId,
      securitizedSatoshis,
      microgonsAtTargetPerBtc: basis.microgonsAtTargetPerBtc,
      securitizationCoverageMicrogons: fundedCoverageMicrogons,
      // A full return unwinds the entire contract, including its unactivated collateral.
      securitizationCollateralMicrogons: collateralMicrogons,
      securitizationTick: basis.tick,
      cosignerGuarantee: guarantee,
      fundedSatoshis: lock.fundedSatoshis,
      fundingUtxos: lock.fundingUtxos.map(([utxoRef, satoshis]) => ({
        utxoRef: { txid: utxoRef.txid, vout: utxoRef.outputIndex },
        satoshis,
      })),
      fissionedSatoshis: lock.fissionedSatoshis,
      ownerAccount: lock.ownerAccount,
      securityFees: lock.securityFees,
      couponFeesPaid: lock.couponPaidFees,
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
      createdAtHeight: lock.createdAtHeight,
      securitizationHoldExpirationBitcoinHeight: lock.securitizationHoldExpirationBitcoinHeight,
      isFlexible: lock.isFlexible,
      fundHoldExtensionsByBitcoinExpirationHeight: Object.fromEntries(
        Object.entries(fundHoldExtensions).map(([height, amount]) => [Number(height), amount]),
      ),
      createdAtArgonBlock: lock.createdAtArgonBlock,
    });
  }

  private transferredFissionCoverage(satoshis: bigint, runtimeSpecVersion: number): bigint {
    const guarantee = this.cosignerGuarantee;
    if (!guarantee || guarantee.basis.satoshis === 0n) return 0n;

    let transferredSatoshis = bigIntMin(satoshis, this.securitizedSatoshis);
    if (runtimeSpecVersion < 166) {
      // Earlier runtimes keep existing coverage on the Lock for its remaining Bitcoin first.
      const remainingSatoshis = this.fundedSatoshis - this.fissionedSatoshis - satoshis;
      transferredSatoshis = bigIntMax(this.securitizedSatoshis - remainingSatoshis, 0n);
    }
    return (guarantee.guaranteedMicrogons * transferredSatoshis) / guarantee.basis.satoshis;
  }

  // Runtime 160 compatibility. Its Fissions use the parent Lock's coverage.

  /** Runtime 160 needs a Lock change to cover its Fissions together; 161 changes each Fission's own guarantee. */
  public static calculateResecuritizationForRatchet(args: {
    lockId: number;
    lock: NonNullable<LiveQueryRecord<'bitcoinLocks', 'locksById'>>;
    lockFissions: readonly BitcoinFission[];
    selectedFissionIds: ReadonlySet<number>;
    microgonsAtTargetPerBtc: bigint;
    priceIndex: PriceIndex;
  }) {
    const { lockId, lock: runtimeLock, lockFissions, selectedFissionIds, microgonsAtTargetPerBtc, priceIndex } = args;
    if ('cosignerGuarantee' in runtimeLock) return;
    if (!lockFissions.some(fission => selectedFissionIds.has(fission.fissionId))) return;
    const lock = BitcoinLock.fromRuntime(lockId, runtimeLock);
    let requiredLiquidity = 0n;
    let requiredRate = 0n;
    for (const fission of lockFissions) {
      let rate = fission.microgonsAtTargetPerBtc;
      let liquidity = fission.liquidityPromised;
      if (selectedFissionIds.has(fission.fissionId)) {
        rate = microgonsAtTargetPerBtc;
        liquidity = BitcoinLock.calculateLiquidityPromised({
          priceIndex,
          satoshis: fission.satoshis,
          microgonsAtTargetPerBtc: rate,
        });
      }
      requiredLiquidity += liquidity;
      requiredRate = bigIntMax(requiredRate, rate);
    }

    const satoshis = bigIntMax(
      lock.fissionedSatoshis,
      BitcoinLock.satoshisRequiredForRedemptionAmount(priceIndex, requiredLiquidity, requiredRate),
    );
    if (satoshis === lock.securitizedSatoshis && requiredRate === lock.microgonsAtTargetPerBtc) return;
    const increasesGuarantee = satoshis > lock.securitizedSatoshis || requiredRate > lock.microgonsAtTargetPerBtc;
    return { satoshis, microgonsAtTargetPerBtc: requiredRate, increasesGuarantee };
  }

  public static calculateSharedGuaranteeCoverage(args: {
    fundedSatoshis: bigint;
    basisSatoshis: bigint;
    coverageMicrogons: bigint;
  }): bigint {
    const { fundedSatoshis, basisSatoshis, coverageMicrogons } = args;
    if (basisSatoshis === 0n) return 0n;

    const fundedShare = new FixedU128BigNumber(bigIntMin(fundedSatoshis, basisSatoshis)).dividedBy(basisSatoshis);
    return bigNumberToBigInt(fundedShare.multipliedBy(coverageMicrogons));
  }

  private static maximumSatoshisWithinVaultCapacity(
    availableSatoshis: bigint,
    fitsVaultCapacity: (satoshis: bigint) => boolean,
  ): bigint {
    if (fitsVaultCapacity(availableSatoshis)) return availableSatoshis;
    let lower = 0n;
    let upper = availableSatoshis;
    while (lower + 1n < upper) {
      const middle = (lower + upper) / 2n;
      if (fitsVaultCapacity(middle)) lower = middle;
      else upper = middle;
    }
    return lower;
  }
}

export interface IBitcoinLockConfig {
  lockReleaseCosignDeadlineFrames: number;
  securitizationHoldBlocks: number;
  ticksPerBitcoinBlock: bigint;
  ticksPerFrame: number;
  tickDurationMillis: number;
  bitcoinNetwork: BitcoinUtxosBitcoinNetworkResultSpec100;
}

export interface IReleaseRequest {
  toScriptPubkey: string;
  bitcoinNetworkFee: bigint;
  destinationSatoshis: bigint;
  changeSatoshis: bigint;
}

export interface IReleaseRequestDetails extends IReleaseRequest {
  lockId: number;
  vaultId: number;
  releaseNumber: number;
  cosignDueFrame: number;
  expectedTransactionId: string;
  securitizationAtRisk: bigint;
}

export interface IBitcoinLock {
  lockId: number;
  p2wshScriptHashHex: string;
  vaultId: number;
  securitizedSatoshis: bigint;
  microgonsAtTargetPerBtc: bigint;
  securitizationCoverageMicrogons: bigint;
  /** Full contract collateral; funded coverage may be smaller after a partial return. */
  securitizationCollateralMicrogons?: bigint;
  securitizationTick: number;
  fundedSatoshis: bigint;
  fundingUtxos: IBitcoinLockFundingUtxo[];
  fissionedSatoshis: bigint;
  ownerAccount: string;
  securitizationRatio?: number;
  cosignerGuarantee?: BitcoinCosignerGuarantee;
  securityFees: bigint;
  couponFeesPaid: bigint;
  vaultPubkey: string;
  vaultClaimPubkey: string;
  ownerPubkey: string;
  vaultXpubSources: {
    parentFingerprint: Uint8Array;
    cosignHdIndex: number;
    claimHdIndex: number;
  };
  vaultClaimHeight: number;
  openClaimHeight: number;
  createdAtHeight: number;
  securitizationHoldExpirationBitcoinHeight: number | null;
  isFlexible: boolean;
  fundHoldExtensionsByBitcoinExpirationHeight: Record<number, bigint>;
  createdAtArgonBlock: number;
}

export type IBitcoinLockDetails = Pick<
  IBitcoinLock,
  | 'lockId'
  | 'p2wshScriptHashHex'
  | 'vaultId'
  | 'securitizedSatoshis'
  | 'fundedSatoshis'
  | 'fundingUtxos'
  | 'ownerAccount'
  | 'securitizationRatio'
  | 'securityFees'
  | 'couponFeesPaid'
  | 'vaultPubkey'
  | 'vaultClaimPubkey'
  | 'ownerPubkey'
  | 'vaultXpubSources'
  | 'vaultClaimHeight'
  | 'openClaimHeight'
  | 'createdAtHeight'
  | 'securitizationHoldExpirationBitcoinHeight'
  | 'isFlexible'
  | 'fundHoldExtensionsByBitcoinExpirationHeight'
  | 'createdAtArgonBlock'
>;

export interface IBitcoinLockFundingUtxo {
  utxoRef: { txid: string; vout: number };
  satoshis: bigint;
}

export function convertBitcoinTargetValueToPricePerBtc(targetMicrogons: bigint, satoshis: bigint): bigint {
  // Spec 159 first rounds the BTC/satoshi ratio with FixedU128::from_rational,
  // then floors its product with the old Lock's total target value.
  const satoshisRatio = new FixedU128BigNumber(SATS_PER_BTC).dividedBy(satoshis);
  const price = BigInt(satoshisRatio.multipliedBy(targetMicrogons).integerValue(BigNumber.ROUND_DOWN).toFixed());
  return bigIntMin(price, 2n ** 128n - 1n);
}

/** The runtime emits the owner-paid guarantee fee before the action's completion event. */
export function readBitcoinGuaranteeFee(
  events: readonly HistoricalEvent[],
  eventIndex: number,
  ownerAccount: string,
): bigint {
  let fee = 0n;
  for (let index = eventIndex - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.section === 'bitcoinFissions' || event.section === 'utility') break;
    if (
      event.section === 'bitcoinLocks' &&
      (event.method === 'BitcoinLockCreated' ||
        event.method === 'BitcoinLockResecuritized' ||
        event.method === 'BitcoinLockGuaranteeSet')
    ) {
      break;
    }
    if (
      event.section === 'balances' &&
      event.method === 'TransferAndHold' &&
      event.data.source === ownerAccount &&
      event.data.reason.type === 'Vaults' &&
      event.data.reason.value.type === 'PendingCollect'
    ) {
      fee += event.data.transferred;
    }
    if (
      event.section === 'treasuryPositions' &&
      event.method === 'CollectAccrued' &&
      event.data.source.type === 'Vaults'
    ) {
      fee += event.data.amount;
    }
  }
  return fee;
}

function assertHexScriptPubkey(toScriptPubkey: string): void {
  if (!toScriptPubkey.startsWith('0x')) {
    throw new Error('toScriptPubkey must be a hex string starting with 0x');
  }
}
