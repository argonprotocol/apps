import type { AddressTxsUtxo } from '@mempool/mempool.js/lib/interfaces/bitcoin/addresses';
import type { Tx, TxOutspend, TxStatus } from '@mempool/mempool.js/lib/interfaces/bitcoin/transactions';
import { createDeferred, fetch } from '@argonprotocol/apps-core';
import { BitcoinNetwork } from '@argonprotocol/bitcoin';

export interface IMempoolTxStatus {
  isConfirmed: boolean;
  transactionBlockHeight: number;
  transactionBlockTime: number;
  transactionBlockHash?: string;
  argonBitcoinHeight: number;
}

export interface IMempoolFeeRate {
  feeRate: bigint; // sat/vB
  estimatedMinutes: number; // estimated time in minutes for the transaction to be included
}

export interface IMempoolFeeRates {
  fast: IMempoolFeeRate;
  medium: IMempoolFeeRate;
  slow: IMempoolFeeRate;
}

export const DEFAULT_BITCOIN_FEE_RATES: IMempoolFeeRates = {
  fast: { feeRate: 10n, estimatedMinutes: 10 },
  medium: { feeRate: 5n, estimatedMinutes: 30 },
  slow: { feeRate: 3n, estimatedMinutes: 60 },
};

interface IMempoolFeeResponse {
  fastestFee: number;
  halfHourFee: number;
  hourFee: number;
}

export default class BitcoinMempool {
  constructor(private readonly baseUrl?: string) {}

  public async getAddressUtxos(address: string): Promise<AddressTxsUtxo[]> {
    const utxos = await this.fetchJson<AddressTxsUtxo[]>(`address/${address}/utxo`);
    return utxos.map(utxo => {
      const status = { ...utxo.status };
      if (status.block_hash) status.block_hash = this.convertBoundaryTxid(status.block_hash, 'argon');
      return { ...utxo, txid: this.convertBoundaryTxid(utxo.txid, 'argon'), status };
    });
  }

  public async getTipHeight(): Promise<number> {
    return await this.fetchJson<number>('blocks/tip/height');
  }

  public async getRawTransaction(txid: string): Promise<string> {
    const response = await this.fetchText(`tx/${this.convertBoundaryTxid(txid, 'mempool')}/hex`, { timeoutMs: 10_000 });
    if (!response.ok) throw new Error('Unable to read the Bitcoin deposit transaction.');
    return (await response.text()).trim();
  }

  public async getBlockHash(height: number): Promise<string> {
    const response = await this.fetchText(`block-height/${height}`, { timeoutMs: 10_000 });
    if (!response.ok) throw new Error('Unable to verify the canonical Bitcoin block.');
    const hash = (await response.text()).trim();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid Bitcoin block hash.');
    return this.convertBoundaryTxid(hash, 'argon');
  }

  public async getTxStatus(
    txid: string,
    oracleBitcoinBlockHeight: number,
    timeoutMs: number = 10e3,
  ): Promise<IMempoolTxStatus | undefined> {
    let status: TxStatus | undefined;
    let lastError: unknown;
    for (const mempoolTxid of this.toMempoolTxidCandidates(txid)) {
      try {
        // Electrs reports an unconfirmed status even for transactions it has never seen.
        const transaction = await this.fetchJson<Tx>(`tx/${mempoolTxid}`, timeoutMs);
        status = transaction.status;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!status) {
      const message = lastError instanceof Error ? lastError.message : String(lastError ?? '');
      console.warn(`Transaction status for txid ${txid} not found in mempool. ${message}`);
      console.warn(`Transaction status for txid ${txid} not found.`);
      return;
    }

    return {
      isConfirmed: status.confirmed,
      transactionBlockHeight: status.block_height,
      transactionBlockTime: status.block_time,
      transactionBlockHash: status.block_hash && this.convertBoundaryTxid(status.block_hash, 'argon'),
      argonBitcoinHeight: oracleBitcoinBlockHeight,
    };
  }

  public async getOutspendStatus(
    fundingTxid: string,
    fundingVout: number,
    oracleBitcoinBlockHeight: number,
    timeoutMs: number = 10e3,
  ): Promise<(IMempoolTxStatus & { txid: string }) | undefined> {
    let outspend: TxOutspend | undefined;
    let lastError: unknown;
    for (const mempoolTxid of this.toMempoolTxidCandidates(fundingTxid)) {
      try {
        outspend = await this.fetchJson<TxOutspend>(`tx/${mempoolTxid}/outspend/${fundingVout}`, timeoutMs);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!outspend) {
      const message = lastError instanceof Error ? lastError.message : String(lastError ?? '');
      throw new Error(`Funding outspend for txid ${fundingTxid}:${fundingVout} not found in mempool. ${message}`);
    }
    if (!outspend.spent) return;

    return {
      txid: this.convertBoundaryTxid(outspend.txid, 'argon'),
      isConfirmed: outspend.status.confirmed,
      transactionBlockHeight: outspend.status.block_height,
      transactionBlockTime: outspend.status.block_time,
      argonBitcoinHeight: oracleBitcoinBlockHeight,
    };
  }

  public async broadcastTx(hexTx: string, timeoutMs: number = 20e3): Promise<string> {
    const response = await this.fetchText('tx', {
      timeoutMs,
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: hexTx,
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to broadcast transaction: ${response.status} ${response.statusText} - ${errorText}`);
    }
    const mempoolTxid = (await response.text()).trim();
    if (!mempoolTxid.match(/^[0-9a-fA-F]{64}$/)) {
      throw new Error(`Invalid transaction ID returned from broadcast: ${mempoolTxid}`);
    }
    return this.convertBoundaryTxid(mempoolTxid, 'argon');
  }

  public async getFeeRates(network: BitcoinNetwork): Promise<IMempoolFeeRates> {
    if (network === BitcoinNetwork.Regtest) {
      return DEFAULT_BITCOIN_FEE_RATES;
    }
    const data = await this.fetchJson<IMempoolFeeResponse>('v1/fees/recommended');
    return {
      fast: { feeRate: BigInt(data.fastestFee), estimatedMinutes: 10 },
      medium: { feeRate: BigInt(data.halfHourFee), estimatedMinutes: 30 },
      slow: { feeRate: BigInt(data.hourFee), estimatedMinutes: 60 },
    };
  }

  public txUrl(txid: string): string {
    const mempoolTxid = this.convertBoundaryTxid(txid, 'mempool');
    const base = (this.baseUrl ?? 'https://mempool.space/api').replace(/\/api\/?$/, '');
    return `${base}/tx/${mempoolTxid}`;
  }

  public displayTxid(txid: string): string {
    const mempoolTxid = this.convertBoundaryTxid(txid, 'mempool');
    return `${mempoolTxid.slice(0, 8)}...${mempoolTxid.slice(-8)}`;
  }

  private getApiUrl(path: string): string {
    const baseUrl = this.baseUrl ?? 'https://mempool.space/api';
    return `${baseUrl}/${path}`;
  }

  private convertBoundaryTxid(txid: string, target: 'mempool' | 'argon'): string {
    const normalized = this.normalizeHexTxid(txid);
    if (!normalized) {
      return txid;
    }
    if (target === 'argon') {
      if (this.isPrefixedHex(txid)) return `0x${normalized}`;
      return `0x${this.reverseHexTxid(normalized)}`;
    }
    if (this.isPrefixedHex(txid)) return this.reverseHexTxid(normalized);
    return normalized;
  }

  private toMempoolTxidCandidates(txid: string): string[] {
    const normalized = this.normalizeHexTxid(txid);
    if (!normalized) return [txid];
    if (this.isPrefixedHex(txid)) {
      return [this.reverseHexTxid(normalized)];
    }
    const reversed = this.reverseHexTxid(normalized);
    if (reversed === normalized) return [normalized];
    return [normalized, reversed];
  }

  private normalizeHexTxid(txid: string): string | undefined {
    const normalized = (this.isPrefixedHex(txid) ? txid.slice(2) : txid).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalized)) return;
    return normalized;
  }

  private isPrefixedHex(txid: string): boolean {
    return txid.startsWith('0x') || txid.startsWith('0X');
  }

  private reverseHexTxid(hex: string): string {
    return hex.match(/../g)?.reverse().join('') ?? hex;
  }

  private async fetchJson<T>(path: string, timeoutMs: number = 15e3): Promise<T> {
    const url = this.getApiUrl(path);
    const response = await this.fetchText(path, { timeoutMs });
    if (!response.ok) {
      const errorBody = (await response.text()).trim();
      const suffix = errorBody ? ` - ${errorBody}` : '';
      throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}${suffix}`);
    }
    return (await response.json()) as T;
  }

  private async fetchText(path: string, options: RequestInit & { timeoutMs: number }): Promise<Response> {
    const { timeoutMs, signal: callerSignal, ...init } = options;
    const url = this.getApiUrl(path);
    const isReadOnlyRequest = (init.method ?? 'GET').toUpperCase() === 'GET';

    for (let attempt = 0; ; attempt += 1) {
      callerSignal?.throwIfAborted();
      const controller = new AbortController();
      const interrupted = createDeferred<never>();
      const timeoutError = new Error('The Bitcoin service timed out. Please try again.');
      const timeout = setTimeout(() => {
        controller.abort();
        interrupted.reject(timeoutError);
      }, timeoutMs);
      const onCallerAbort = () => {
        controller.abort();
        interrupted.reject(callerSignal!.reason);
      };
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

      try {
        const request = fetch(url, {
          ...init,
          signal: controller.signal,
          cache: init.cache ?? 'no-store',
        }).then(async response => {
          const body = await response.text();
          return new Response(body || null, response);
        });

        // Tauri's abort signal does not interrupt a stalled native response body.
        return await Promise.race([request, interrupted.promise]);
      } catch (error) {
        callerSignal?.throwIfAborted();
        if (!controller.signal.aborted) throw error;

        // Tauri rejects aborted HTTP requests with a string rather than an AbortError.
        // Retry only reads; a timed-out broadcast may already have been accepted.
        if (isReadOnlyRequest && attempt === 0) continue;
        throw timeoutError;
      } finally {
        clearTimeout(timeout);
        callerSignal?.removeEventListener('abort', onCallerAbort);
      }
    }
  }
}
