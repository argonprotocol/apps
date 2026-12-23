import * as Fs from 'node:fs';
import * as Http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import Path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOperationalAccessProof,
  JsonExt,
  MiningFrames,
  NetworkConfig,
  signRouterAuthAccountBinding,
  signRouterAuthChallenge,
  signBitcoinCooperativeReleaseRequest,
  ServerMaintenanceSchema,
  type ArgonCurrentQueryClient,
  type IBitcoinCooperativeReleaseRequest,
  type IBitcoinCooperativeReleaseMailboxRecord,
  UserRole,
  type IEthereumGatewayCatchUpResponse,
  type IEthereumGatewayRelayStatus,
  type ITreasuryMemberSeal,
  type RouterAuthRole,
} from '@argonprotocol/apps-core';
import { Keyring, type KeyringPair } from '@argonprotocol/mainchain';
import { Db as RouterDb } from '../src/Db.ts';
import { RouterServer } from '../src/RouterServer.ts';
import type { IRouterAuthServiceOptions } from '../src/RouterAuthService.ts';
import type {
  IBitcoinLockCouponStatus,
  IBitcoinLockStatusResponse,
  IInitializeBitcoinLockResponse,
  IInviteResponse,
  IListBitcoinLockCouponsResponse,
  IListInvitesResponse,
  IOpenInviteResponse,
  IPreviewInviteResponse,
  IRouterAuthChallengeRequest,
  IRouterAuthSessionResponse,
} from '../src/interfaces/index.ts';

const mainchainMocks = vi.hoisted(() => ({
  getMainchainClient: vi.fn(),
}));

vi.mock('../../core/src/MainchainRpcProvider.ts', () => ({
  getMainchainClient: mainchainMocks.getMainchainClient,
}));

NetworkConfig.setNetwork('dev-docker');

type IRouterAddress = {
  host: string;
  port: number;
};

type BotRequest = {
  method: string;
  path: string;
  body: unknown;
};

type BotResponse = {
  status: number;
  body: unknown;
};

describe('RouterServer', () => {
  let routerServer: RouterServer | undefined;
  let routerDb: RouterDb | undefined;
  let botServer: Http.Server | undefined;

  beforeEach(() => {
    mainchainMocks.getMainchainClient.mockImplementation(async () => ({
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({ query: { system: { number: vi.fn().mockResolvedValue(100) } }, tx: {} }),
      tx: {},
      query: {},
    }));
  });

  afterEach(async () => {
    await routerServer?.close().catch(() => undefined);
    routerDb?.close();
    await new Promise<void>(resolve => botServer?.close(() => resolve()) ?? resolve());
    vi.restoreAllMocks();
    mainchainMocks.getMainchainClient.mockReset();
  });

  it('requires authentication for every mailbox operation while keeping existing routes available', async () => {
    routerDb = createDb('router-bitcoin-cooperative-releases-disabled-');
    const started = await startRouterServer(routerDb, () => ({ status: 200, body: { isReady: true } }));
    routerServer = started.routerServer;
    botServer = started.botServer;
    const base = `http://${started.routerAddress.host}:${started.routerAddress.port}`;
    expect((await fetch(`${base}/bitcoin-cooperative-releases/pending`)).status).toBe(503);
    expect((await requestJson(started.routerAddress, '/bitcoin-cooperative-releases', {})).status).toBe(503);
    expect(
      (await requestJson(started.routerAddress, '/bitcoin-cooperative-releases/missing/response', {})).status,
    ).toBe(503);
    expect(JsonExt.parse(await (await fetch(base)).text()).bitcoinCooperativeReleaseMailboxVersion).toBe(0);
    expect((await fetch(`${base}/bot-sync-status`)).status).toBe(200);
  });

  it('delivers immutable owner-authorized returns through authenticated sessions and retains signatures after restart', async () => {
    const dbPath = Path.join(
      Fs.mkdtempSync(Path.join(os.tmpdir(), 'router-bitcoin-cooperative-releases-')),
      'router.sqlite',
    );
    routerDb = new RouterDb(dbPath);
    routerDb.migrate();
    const keys = new Keyring({ type: 'sr25519' });
    const operator = keys.addFromUri('//MailboxOperational');
    const vaultOperator = keys.addFromUri('//MailboxVault');
    const member = keys.addFromUri('//MailboxMember');
    const other = keys.addFromUri('//MailboxOther');
    for (const account of [member, other]) {
      const invite = insertMemberInvite(routerDb, {
        inviteCode: account === member ? 'mailbox-member' : 'mailbox-other',
        name: 'Synthetic member',
        fromName: 'Synthetic operator',
      });
      routerDb.userInvitesTable.claimInvite(invite.id, account.address, account.derive('//auth').address);
    }
    // The finalized chain is the external boundary; HTTP auth, authorization and SQLite remain real.
    let chainAvailable = true;
    const queryFinalizedState = vi
      .spyOn(RouterServer.prototype as any, 'queryFinalizedState')
      .mockImplementation(async query => {
        if (!chainAvailable) throw new Error('Archive unavailable');
        const read = query as (client: ArgonCurrentQueryClient) => Promise<unknown>;
        return read({
          query: {
            vaults: {
              vaultsById: async (id: number) => (id === 7 ? { operatorAccountId: vaultOperator.address } : null),
              vaultIdByOperator: async (account: string) => (account === vaultOperator.address ? 7 : null),
            },
          },
        } as unknown as ArgonCurrentQueryClient);
      });
    const started = await startRouterServer(routerDb, () => ({ status: 404, body: {} }), {
      adminOperatorAccountId: operator.address,
      vaultOperatorAddress: vaultOperator.address,
    });
    routerServer = started.routerServer;
    botServer = started.botServer;
    const { session: memberSession } = await login(
      started.routerAddress,
      member,
      UserRole.Member,
      member.derive('//auth'),
    );
    const { session: otherSession } = await login(
      started.routerAddress,
      other,
      UserRole.Member,
      other.derive('//auth'),
    );
    const { session: adminSession } = await login(started.routerAddress, operator);
    const request = createCooperativeReleaseRequest(member);
    const path = withSessionId('/bitcoin-cooperative-releases', memberSession.sessionId);
    expect((await requestJson(started.routerAddress, path, request)).status).toBe(200);
    const duplicate = await requestJson(started.routerAddress, path, request);
    expect(duplicate.status).toBe(200);
    const original = JsonExt.parse<{ bitcoinCooperativeRelease: IBitcoinCooperativeReleaseMailboxRecord }>(
      await duplicate.text(),
    ).bitcoinCooperativeRelease;
    expect(routerDb.bitcoinCooperativeReleasesTable.pending(7).requests).toHaveLength(1);
    expect(original.request.destinationSatoshis).toBe(49_000n);
    const withRemovalEvidence = { ...request, removalBlockNumber: 180 };
    const amended = await requestJson(started.routerAddress, path, withRemovalEvidence);
    expect(amended.status).toBe(200);
    expect(JsonExt.parse(await amended.text()).bitcoinCooperativeRelease.request).toEqual(withRemovalEvidence);
    expect(
      (await requestJson(started.routerAddress, path, { ...withRemovalEvidence, removalBlockNumber: 181 })).status,
    ).toBe(409);
    const alteredTerms = { ...withRemovalEvidence, destinationSatoshis: 48_000n, bitcoinNetworkFee: 2_000n };
    alteredTerms.requestSignature = signBitcoinCooperativeReleaseRequest(member, alteredTerms);
    expect((await requestJson(started.routerAddress, path, alteredTerms)).status).toBe(409);
    expect((await requestJson(started.routerAddress, path, { ...request, destinationSatoshis: 48_000n })).status).toBe(
      403,
    );
    const changed = { ...request, releaseId: 'different-approved-request' };
    changed.requestSignature = signBitcoinCooperativeReleaseRequest(member, changed);
    expect((await requestJson(started.routerAddress, path, changed)).status).toBe(409);
    expect(
      (
        await requestJson(
          started.routerAddress,
          withSessionId('/bitcoin-cooperative-releases', otherSession.sessionId),
          request,
        )
      ).status,
    ).toBe(403);
    const base = `http://${started.routerAddress.host}:${started.routerAddress.port}`;
    expect(
      (await fetch(withSessionId(`${base}/bitcoin-cooperative-releases/pending`, memberSession.sessionId))).status,
    ).toBe(403);
    const wrongVault = {
      ...request,
      releaseId: 'wrong-vault',
      vaultId: 8,
      utxoRef: { ...request.utxoRef, outputIndex: 1 },
    };
    wrongVault.requestSignature = signBitcoinCooperativeReleaseRequest(member, wrongVault);
    expect((await requestJson(started.routerAddress, path, wrongVault)).status).toBe(403);
    // An unrelated member's signed claim cannot reserve the original owner's outpoint.
    const unrelated = createCooperativeReleaseRequest(other, 'unrelated-member');
    expect(
      (
        await requestJson(
          started.routerAddress,
          withSessionId('/bitcoin-cooperative-releases', otherSession.sessionId),
          unrelated,
        )
      ).status,
    ).toBe(200);

    const responsePath = withSessionId(
      `/bitcoin-cooperative-releases/${request.releaseId}/response`,
      adminSession.sessionId,
    );
    const signature = `0x${'30'.repeat(72)}`;
    expect((await requestJson(started.routerAddress, responsePath, { vaultSignatureHex: signature })).status).toBe(200);
    expect((await requestJson(started.routerAddress, responsePath, { error: 'Late explanation.' })).status).toBe(200);
    expect(
      (await requestJson(started.routerAddress, responsePath, { vaultSignatureHex: `0x${'31'.repeat(72)}` })).status,
    ).toBe(200);
    const rejectionPath = withSessionId(
      '/bitcoin-cooperative-releases/unrelated-member/response',
      adminSession.sessionId,
    );
    expect(
      (await requestJson(started.routerAddress, rejectionPath, { error: 'Deposit amount does not match.' })).status,
    ).toBe(200);
    expect((await requestJson(started.routerAddress, rejectionPath, { vaultSignatureHex: signature })).status).toBe(
      200,
    );
    const rejected = await requestJson(
      started.routerAddress,
      withSessionId('/bitcoin-cooperative-releases', otherSession.sessionId),
      unrelated,
    );
    expect(JsonExt.parse(await rejected.text()).bitcoinCooperativeRelease.operatorError).toBe(
      'Deposit amount does not match.',
    );
    chainAvailable = false;
    queryFinalizedState.mockClear();
    const recovered = await requestJson(started.routerAddress, path, withRemovalEvidence);
    expect(recovered.status).toBe(200);
    expect(JsonExt.parse(await recovered.text()).bitcoinCooperativeRelease.vaultSignatureHex).toBe(signature);
    expect((await requestJson(started.routerAddress, path, alteredTerms)).status).toBe(409);
    expect(
      (
        await requestJson(
          started.routerAddress,
          withSessionId('/bitcoin-cooperative-releases', otherSession.sessionId),
          request,
        )
      ).status,
    ).toBe(403);
    expect(queryFinalizedState).not.toHaveBeenCalled();
    const newRequest = { ...request, releaseId: 'new-during-outage', utxoRef: { ...request.utxoRef, outputIndex: 2 } };
    newRequest.requestSignature = signBitcoinCooperativeReleaseRequest(member, newRequest);
    expect((await requestJson(started.routerAddress, path, newRequest)).ok).toBe(false);
    expect(routerDb.bitcoinCooperativeReleasesTable.fetch(newRequest.releaseId)).toBeUndefined();
    await routerServer.close();
    routerServer = undefined;
    routerDb.close();
    routerDb = new RouterDb(dbPath);
    routerDb.migrate();
    const stored = routerDb.bitcoinCooperativeReleasesTable.fetch(request.releaseId)!;
    expect(stored.request).toEqual(withRemovalEvidence);
    expect(stored.vaultSignatureHex).toBe(signature);
    expect(stored.operatorError).toBeUndefined();
    expect(
      routerDb.bitcoinCooperativeReleasesTable.pending(7).requests.map(record => record.request.releaseId),
    ).toEqual([]);
    expect(routerDb.bitcoinCooperativeReleasesTable.fetch('unrelated-member')?.vaultSignatureHex).toBeUndefined();
    expect(routerDb.bitcoinCooperativeReleasesTable.fetch('unrelated-member')?.operatorError).toBe(
      'Deposit amount does not match.',
    );
  });

  it('pages pending requests while excluding terminal rejections', async () => {
    routerDb = createDb('router-bitcoin-return-pages-');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//MailboxPagingMember');
    for (let i = 0; i < 205; i += 1) {
      const request = createCooperativeReleaseRequest(member, `page-${i.toString().padStart(3, '0')}`);
      request.utxoRef = { ...request.utxoRef, outputIndex: i };
      request.requestSignature = signBitcoinCooperativeReleaseRequest(member, request);
      routerDb.bitcoinCooperativeReleasesTable.insert(request);
      if (i < 100)
        routerDb.bitcoinCooperativeReleasesTable.respond(request.releaseId, {
          error: 'Unable to verify this deposit.',
        });
    }
    const first = routerDb.bitcoinCooperativeReleasesTable.pending(7);
    expect(first.requests).toHaveLength(100);
    expect(first.requests[0].request.releaseId).toBe('page-100');
    const second = routerDb.bitcoinCooperativeReleasesTable.pending(7, first.nextCursor);
    expect(second.requests).toHaveLength(5);
    expect(second.requests.at(-1)?.request.releaseId).toBe('page-204');
    expect(second.nextCursor).toBeUndefined();
    expect(new Set([...first.requests, ...second.requests].map(record => record.request.releaseId)).size).toBe(105);
  });

  it('publicly exposes the bot sync status', async () => {
    routerDb = createDb('router-server-bot-sync-status-');
    const botSyncStatus = {
      isReady: false,
      isSyncing: true,
      syncProgress: 42.5,
    };
    const handleBotRequest = vi.fn(() => ({ status: 200, body: botSyncStatus }));
    const started = await startRouterServer(routerDb, handleBotRequest);
    routerServer = started.routerServer;
    botServer = started.botServer;

    const response = await fetch(`http://${started.routerAddress.host}:${started.routerAddress.port}/bot-sync-status`);

    expect(response.status).toBe(200);
    expect(JsonExt.parse(await response.text())).toEqual(botSyncStatus);
    expect(handleBotRequest).toHaveBeenCalledWith({ method: 'GET', path: '/sync-status', body: undefined });
  });

  it('validates invite payload before creating an invite', async () => {
    routerDb = createDb('router-server-create-validation-');

    const started = await startRouterServer(routerDb, () => ({
      status: 200,
      body: { status: 'ok' },
    }));
    routerServer = started.routerServer;
    botServer = started.botServer;

    const invalidVaultResponse = await requestJson(started.routerAddress, '/invites/create', {
      name: 'Casey',
      fromName: 'Operator One',
      vaultId: 0,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      expiresAfterTicks: 60,
    });
    expect(invalidVaultResponse.status).toBe(400);
    expect(await invalidVaultResponse.text()).toContain('A vault is required to create an invite.');

    const invalidExpiryResponse = await requestJson(started.routerAddress, '/invites/create', {
      name: 'Casey',
      fromName: 'Operator One',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      expiresAfterTicks: 0,
    });
    expect(invalidExpiryResponse.status).toBe(400);
    expect(await invalidExpiryResponse.text()).toContain('Invite expiry must be greater than zero.');

    const invalidEstimatedGiftUsdResponse = await requestJson(started.routerAddress, '/invites/create', {
      name: 'Casey',
      fromName: 'Operator One',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: -1,
      expiresAfterTicks: 60,
    });
    expect(invalidEstimatedGiftUsdResponse.status).toBe(400);
    expect(await invalidEstimatedGiftUsdResponse.text()).toContain(
      'Estimated gift USD must be a valid non-negative number.',
    );

    const invalidBtcPctFeeResponse = await requestJson(started.routerAddress, '/invites/create', {
      name: 'Casey',
      fromName: 'Operator One',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: -1,
      expiresAfterTicks: 60,
    });
    expect(invalidBtcPctFeeResponse.status).toBe(400);
    expect(await invalidBtcPctFeeResponse.text()).toContain('BTC percent fee must be a valid non-negative number.');
    expect(listMemberInvites(routerDb)).toEqual([]);
  });

  it('lists unified invites with their latest bitcoin coupon', async () => {
    routerDb = createDb('router-server-list-invites-');

    const olderInvite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    const newerInvite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-2',
      name: 'Riley',
      fromName: 'Operator One',
    });

    const coupon = insertCoupon(routerDb, {
      userId: newerInvite.id,
      offerCode: 'offer-code-2',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
    });

    const started = await startRouterServer(routerDb, () => ({ status: 404, body: { error: 'Not Found' } }));
    routerServer = started.routerServer;
    botServer = started.botServer;

    const response = await fetch(`http://${started.routerAddress.host}:${started.routerAddress.port}/invites`);
    expect(response.status).toBe(200);

    const body = JsonExt.parse<IListInvitesResponse>(await response.text());
    expect(body.invites.map(x => x.inviteCode)).toEqual([newerInvite.inviteCode, olderInvite.inviteCode]);
    expect(body.invites[0].vaultId).toBeUndefined();
    expect(body.invites[0].bitcoinLockCoupon).toEqual({ coupon, status: 'Open' });
    expect(body.invites[1].bitcoinLockCoupon).toBeUndefined();
  });

  it('serves downstream coupon polling while the local-node connection remains pending at startup', async () => {
    routerDb = createDb('router-server-mainchain-recovery-');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'fee-credit-offer',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      feeCreditMicrogons: 100_000n,
      accountId: 'member-account',
    });

    const archiveClient = {
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
    };
    const localClient = {
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({ query: { system: { number: vi.fn().mockResolvedValue(100) } }, tx: {} }),
      tx: {},
      query: {},
    };
    const localConnection = Promise.withResolvers<typeof localClient>();
    mainchainMocks.getMainchainClient.mockImplementation((url: string) =>
      url === 'http://local-mainchain.test' ? localConnection.promise : Promise.resolve(archiveClient),
    );

    const started = await startRouterServer(routerDb, () => ({ status: 200, body: [] }), {
      localNodeUrl: 'http://local-mainchain.test',
      mainNodeUrl: 'wss://archive-mainchain.test',
    });
    routerServer = started.routerServer;
    botServer = started.botServer;

    await vi.waitFor(() => expect(mainchainMocks.getMainchainClient).toHaveBeenCalledTimes(2));
    const response = await fetch(
      `http://${started.routerAddress.host}:${started.routerAddress.port}/bitcoin-lock-coupons/fee-credit-offer`,
    );
    expect(response.status).toBe(200);
    const body = JsonExt.parse<IBitcoinLockStatusResponse>(await response.text());
    expect(body.bitcoinLock).toMatchObject({
      coupon: { offerCode: 'fee-credit-offer', feeCreditMicrogons: 100_000n },
      remainingFeeCreditMicrogons: 100_000n,
      status: 'Open',
    });
    localConnection.resolve(localClient);
    await vi.waitFor(() => expect(localClient.at).toHaveBeenCalledOnce());
  });

  it('retries a failed local connection without waiting for it before serving', async () => {
    routerDb = createDb('router-server-local-retry-');
    const archiveClient = { disconnect: vi.fn().mockResolvedValue(undefined), on: vi.fn() };
    const localClient = {
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({ query: { system: { number: vi.fn().mockResolvedValue(100) } }, tx: {} }),
      tx: {},
      query: {},
    };
    let localAttempts = 0;
    mainchainMocks.getMainchainClient.mockImplementation(async (url: string) => {
      if (url !== 'http://local-mainchain.test') return archiveClient;
      localAttempts += 1;
      if (localAttempts === 1) throw new Error('Local node is starting');
      return localClient;
    });

    vi.useFakeTimers();
    try {
      const started = await startRouterServer(routerDb, () => ({ status: 200, body: [] }), {
        localNodeUrl: 'ws://local-mainchain.test',
        mainNodeUrl: 'ws://archive-mainchain.test',
      });
      routerServer = started.routerServer;
      botServer = started.botServer;

      expect(localAttempts).toBe(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(localAttempts).toBe(2);
      expect(localClient.at).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a timed-out local connection and disconnects a late stale client', async () => {
    routerDb = createDb('router-server-local-timeout-');
    const archiveClient = { disconnect: vi.fn().mockResolvedValue(undefined), on: vi.fn() };
    const staleClient = { disconnect: vi.fn().mockResolvedValue(undefined), on: vi.fn() };
    const localClient = {
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({ query: { system: { number: vi.fn().mockResolvedValue(100) } }, tx: {} }),
      tx: {},
      query: {},
    };
    const stalledConnection = Promise.withResolvers<object>();
    let localAttempts = 0;
    mainchainMocks.getMainchainClient.mockImplementation(async (url: string) => {
      if (url !== 'http://local-mainchain.test') return archiveClient;
      localAttempts += 1;
      return localAttempts === 1 ? stalledConnection.promise : localClient;
    });

    vi.useFakeTimers();
    try {
      const started = await startRouterServer(routerDb, () => ({ status: 200, body: [] }), {
        localNodeUrl: 'ws://local-mainchain.test',
        mainNodeUrl: 'ws://archive-mainchain.test',
      });
      routerServer = started.routerServer;
      botServer = started.botServer;

      await vi.advanceTimersByTimeAsync(8_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(localAttempts).toBe(2);
      expect(localClient.at).toHaveBeenCalledOnce();

      stalledConnection.resolve(staleClient);
      await vi.waitFor(() => expect(staleClient.disconnect).toHaveBeenCalledOnce());
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes without waiting for a pending local connection', async () => {
    routerDb = createDb('router-server-close-pending-local-');
    const archiveClient = { disconnect: vi.fn().mockResolvedValue(undefined), on: vi.fn() };
    const localClient = { disconnect: vi.fn().mockResolvedValue(undefined), on: vi.fn() };
    const localConnection = Promise.withResolvers<typeof localClient>();
    mainchainMocks.getMainchainClient.mockImplementation((url: string) =>
      url === 'http://local-mainchain.test' ? localConnection.promise : Promise.resolve(archiveClient),
    );

    const started = await startRouterServer(routerDb, () => ({ status: 200, body: [] }), {
      localNodeUrl: 'ws://local-mainchain.test',
      mainNodeUrl: 'ws://archive-mainchain.test',
    });
    routerServer = started.routerServer;
    botServer = started.botServer;
    await vi.waitFor(() => expect(mainchainMocks.getMainchainClient).toHaveBeenCalledTimes(2));

    await routerServer.close();
    routerServer = undefined;
    localConnection.resolve(localClient);
    await vi.waitFor(() => expect(localClient.disconnect).toHaveBeenCalledOnce());
  });

  it('reconnects to the archive after its initial connection fails', async () => {
    routerDb = createDb('router-server-archive-recovery-');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    const coupon = insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'fee-credit-offer',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      feeCreditMicrogons: 1_000n,
      accountId: 'member-account',
    });
    restoreSignedUse(routerDb, coupon.id, 'lock-1');
    const archiveClient = {
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({
        query: {
          bitcoinLocks: { lastFeeCouponNonceByVaultAndAccount: vi.fn().mockResolvedValue(1n) },
          miningSlot: { nextFrameId: vi.fn().mockResolvedValue(2) },
        },
      }),
      tx: {},
    };
    const localConnection = new Promise<never>(() => undefined);
    let archiveAttempts = 0;
    mainchainMocks.getMainchainClient.mockImplementation(async (url: string) => {
      if (url === 'http://local-mainchain.test') return localConnection;
      archiveAttempts += 1;
      if (archiveAttempts === 1) throw new Error('Archive is starting');
      return archiveClient;
    });

    const started = await startRouterServer(routerDb, () => ({ status: 200, body: [] }), {
      localNodeUrl: 'ws://local-mainchain.test',
      mainNodeUrl: 'ws://archive-mainchain.test',
    });
    routerServer = started.routerServer;
    botServer = started.botServer;
    await vi.waitFor(() =>
      expect(routerDb!.bitcoinLockCouponsTable.fetchUseByRequestId('lock-1')?.status).toBe('Finalized'),
    );
    expect(archiveAttempts).toBe(2);
    expect(archiveClient.at).toHaveBeenCalledWith('0xfinalized');
  });

  it('falls back to archive after a stale local query and uses a replacement local client', async () => {
    routerDb = createDb('router-server-stale-mainchain-recovery-');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    const localQuery = vi.fn().mockRejectedValue(new Error('WebSocket is not connected'));
    const localClient = {
      name: 'local',
      isConnected: false,
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({
        query: {
          system: { number: vi.fn().mockResolvedValue(100) },
          bitcoinLocks: { lastFeeCouponNonceByVaultAndAccount: localQuery },
          miningSlot: { nextFrameId: vi.fn().mockResolvedValue(2) },
        },
        tx: {},
      }),
      tx: {},
    };
    const archiveClient = {
      name: 'archive',
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({
        query: {
          bitcoinLocks: { lastFeeCouponNonceByVaultAndAccount: vi.fn().mockResolvedValue(1n) },
          miningSlot: { nextFrameId: vi.fn().mockResolvedValue(2) },
        },
      }),
      tx: {},
    };
    const replacementQuery = vi.fn().mockResolvedValue(2n);
    const replacementLocalClient = {
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({
        query: {
          system: { number: vi.fn().mockResolvedValue(100) },
          bitcoinLocks: { lastFeeCouponNonceByVaultAndAccount: replacementQuery },
          miningSlot: { nextFrameId: vi.fn().mockResolvedValue(2) },
        },
        tx: {},
      }),
      tx: {},
    };
    let localAttempts = 0;
    mainchainMocks.getMainchainClient.mockImplementation(async (url: string) => {
      if (url !== 'http://local-mainchain.test') return archiveClient;
      localAttempts += 1;
      return localAttempts === 1 ? localClient : replacementLocalClient;
    });

    const started = await startRouterServer(routerDb, () => ({ status: 200, body: [] }), {
      localNodeUrl: 'ws://local-mainchain.test',
      mainNodeUrl: 'ws://archive-mainchain.test',
    });
    routerServer = started.routerServer;
    botServer = started.botServer;

    await vi.waitFor(() => expect(localClient.at).toHaveBeenCalledOnce());
    await Promise.resolve();
    const coupon = insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'fee-credit-offer',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      feeCreditMicrogons: 1_000n,
      accountId: 'member-account',
    });
    restoreSignedUse(routerDb, coupon.id, 'lock-1');

    await vi.waitFor(async () => {
      await fetch(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/bitcoin-lock-coupons/fee-credit-offer`,
      );
      expect(routerDb!.bitcoinLockCouponsTable.fetchUseByRequestId('lock-1')?.status).toBe('Finalized');
    });
    expect(localQuery).toHaveBeenCalled();
    expect(archiveClient.at).toHaveBeenCalledWith('0xfinalized');
    await vi.waitFor(() => expect(replacementLocalClient.at).toHaveBeenCalledOnce());
    restoreSignedUse(routerDb, coupon.id, 'lock-2', 2n);
    await vi.waitFor(async () => {
      await fetch(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/bitcoin-lock-coupons/fee-credit-offer`,
      );
      expect(routerDb!.bitcoinLockCouponsTable.fetchUseByRequestId('lock-2')?.status).toBe('Finalized');
    });
    expect(replacementQuery).toHaveBeenCalled();
  });

  it('falls back to archive when a local mainchain query stalls', async () => {
    routerDb = createDb('router-server-stalled-mainchain-query-');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    const localQuery = vi.fn(() => new Promise<never>(() => undefined));
    const localClient = {
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({
        query: {
          system: { number: vi.fn().mockResolvedValue(100) },
          bitcoinLocks: { lastFeeCouponNonceByVaultAndAccount: localQuery },
          miningSlot: { nextFrameId: vi.fn().mockResolvedValue(2) },
        },
        tx: {},
      }),
      tx: {},
    };
    const archiveClient = {
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: vi.fn().mockResolvedValue({
        query: {
          bitcoinLocks: { lastFeeCouponNonceByVaultAndAccount: vi.fn().mockResolvedValue(1n) },
          miningSlot: { nextFrameId: vi.fn().mockResolvedValue(2) },
        },
      }),
      tx: {},
    };
    mainchainMocks.getMainchainClient.mockImplementation(async (url: string) =>
      url === 'http://local-mainchain.test' ? localClient : archiveClient,
    );
    const started = await startRouterServer(routerDb, () => ({ status: 200, body: [] }), {
      localNodeUrl: 'ws://local-mainchain.test',
      mainNodeUrl: 'ws://archive-mainchain.test',
    });
    routerServer = started.routerServer;
    botServer = started.botServer;
    await vi.waitFor(() => expect(localClient.at).toHaveBeenCalledOnce());
    const coupon = insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'fee-credit-offer',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      feeCreditMicrogons: 1_000n,
      accountId: 'member-account',
    });
    restoreSignedUse(routerDb, coupon.id, 'lock-1');

    vi.useFakeTimers();
    try {
      const responsePromise = fetch(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/bitcoin-lock-coupons/fee-credit-offer`,
      );
      await vi.waitFor(() => expect(localQuery).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(8_000);
      expect((await responsePromise).status).toBe(200);
      await vi.waitFor(() =>
        expect(routerDb!.bitcoinLockCouponsTable.fetchUseByRequestId('lock-1')?.status).toBe('Finalized'),
      );
      expect(archiveClient.at).toHaveBeenCalledWith('0xfinalized');
      expect(localClient.disconnect).toHaveBeenCalledOnce();
      expect(
        mainchainMocks.getMainchainClient.mock.calls.filter(([url]) => url === 'http://local-mainchain.test'),
      ).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists only invite and coupon metadata', async () => {
    routerDb = createDb('router-server-list-invite-metadata-');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//InviteMember');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Member One',
      fromName: 'Operator One',
    });
    routerDb.userInvitesTable.claimInvite(invite.id, member.address, member.address);
    const coupon = insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'offer-code-1',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
    });

    const started = await startRouterServer(routerDb, () => ({ status: 404, body: { error: 'Not Found' } }), {
      mainNodeUrl: 'ws://mainchain.test',
    });
    routerServer = started.routerServer;
    botServer = started.botServer;

    const response = await fetch(`http://${started.routerAddress.host}:${started.routerAddress.port}/invites`);
    expect(response.status).toBe(200);

    const body = JsonExt.parse<IListInvitesResponse>(await response.text());
    expect(body.invites).toHaveLength(1);
    expect(body.invites[0]).toMatchObject({
      inviteCode: invite.inviteCode,
      defaultAccountId: member.address,
      bitcoinLockCoupon: {
        coupon: {
          offerCode: coupon.offerCode,
          vaultId: coupon.vaultId,
        },
        status: 'Open',
      },
    });
    expect(body.invites[0].certificationProgress).toBeUndefined();
    expect(body.invites[0].vaultContribution).toBeUndefined();
  });

  it('regenerates an expired invite in place', async () => {
    routerDb = createDb('router-server-regenerate-invite-');

    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'expired-offer-code',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      expirationTick: 1,
    });

    const started = await startRouterServer(routerDb, () => ({ status: 404, body: { error: 'Not Found' } }));
    routerServer = started.routerServer;
    botServer = started.botServer;

    const response = await requestJson(started.routerAddress, `/invites/${invite.inviteCode}/regenerate`, {
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      expiresAfterTicks: 60,
    });
    expect(response.status).toBe(200);

    const regeneratedInvite = JsonExt.parse<IInviteResponse>(await response.text()).invite;
    expect(regeneratedInvite.id).toBe(invite.id);
    expect(regeneratedInvite.name).toBe(invite.name);
    expect(regeneratedInvite.inviteCode).not.toBe(invite.inviteCode);
    expect(regeneratedInvite.bitcoinLockCoupon?.coupon.offerCode).not.toBe('expired-offer-code');
    expect(regeneratedInvite.bitcoinLockCoupon?.coupon.userId).toBe(invite.id);
    expect(routerDb.userInvitesTable.fetchByCode(invite.inviteCode)).toBeNull();
    expect(routerDb.userInvitesTable.fetchByCode(regeneratedInvite.inviteCode)?.id).toBe(invite.id);
    expect(listMemberInvites(routerDb)).toHaveLength(1);
  });

  it('previews invite coupon details', async () => {
    routerDb = createDb('router-server-preview-invite-');

    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'offer-code-1',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      expiresAfterTicks: 420,
    });
    const requestedAt = Date.now();

    const started = await startRouterServer(routerDb, () => ({ status: 404, body: { error: 'Not Found' } }));
    routerServer = started.routerServer;
    botServer = started.botServer;

    const response = await fetch(
      `http://${started.routerAddress.host}:${started.routerAddress.port}/invites/${encodeURIComponent(invite.inviteCode)}/preview`,
    );
    expect(response.status).toBe(200);

    const body = JsonExt.parse<IPreviewInviteResponse>(await response.text());
    expect(body).toMatchObject({
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      expiresAfterTicks: 420,
      fromName: 'Operator One',
    });
    const previewDuration = 420 * NetworkConfig.tickMillis;
    expect(body.expiresAt.getTime()).toBeGreaterThanOrEqual(requestedAt + previewDuration);
    expect(body.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + previewDuration);
  });

  it('opens an invite using auth account binding and activates the coupon', async () => {
    routerDb = createDb('router-server-open-invite-');

    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//InviteMember');
    const memberAuth = member.derive('//downstream-auth');
    const coupon = insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'offer-code-1',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
    });

    const started = await startRouterServer(routerDb, () => ({ status: 404, body: { error: 'Not Found' } }), {
      adminOperatorAccountId: operator.address,
      restoreKey: `0x${'42'.repeat(32)}`,
    });
    routerServer = started.routerServer;
    botServer = started.botServer;

    const response = await requestJson(
      started.routerAddress,
      `/invites/${encodeURIComponent(invite.inviteCode)}/open`,
      createOpenInviteBody(invite.inviteCode, member, memberAuth),
    );
    expect(response.status).toBe(200);

    const body = JsonExt.parse<IOpenInviteResponse>(await response.text());
    expect(body.fromName).toBe('Operator One');
    expect(body.operatorAccountId).toBe(operator.address);
    expect(body.referrer).toBe(operator.address);
    expect(body.invite.defaultAccountId).toBe(member.address);
    expect(body.invite.operationalAccountId).toBeFalsy();
    expect(body.invite.accessProof).toBeUndefined();
    expect(body.invite.authAccountId).toBe(memberAuth.address);
    expect(body.invite.vaultId).toBe(12);
    expect(body.invite.bitcoinLockCoupon?.coupon).toEqual({
      ...coupon,
      accountId: member.address,
      expirationTick: body.invite.bitcoinLockCoupon?.coupon.expirationTick,
      updatedAt: body.invite.bitcoinLockCoupon?.coupon.updatedAt,
    });
    expect(body.invite.bitcoinLockCoupon?.status).toBe('Open');

    const claimedInvite = routerDb.userInvitesTable.fetchByCode(invite.inviteCode);
    expect(claimedInvite?.defaultAccountId).toBe(member.address);
    expect(claimedInvite?.operationalAccountId).toBeFalsy();
    expect(claimedInvite?.authAccountId).toBe(memberAuth.address);
    expect(claimedInvite?.lastClickedAt).toBeTruthy();
  });

  it('returns a refreshed member backup only after its revision changes', async () => {
    routerDb = createDb('router-server-refresh-member-package-');

    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//InviteMember');
    const memberAuth = member.derive('//upstream-operator-auth');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    routerDb.userInvitesTable.claimInvite(invite.id, member.address, memberAuth.address);

    const started = await startRouterServer(routerDb, () => ({ status: 404, body: { error: 'Not Found' } }), {
      adminOperatorAccountId: operator.address,
      restoreKey: `0x${'42'.repeat(32)}`,
    });
    routerServer = started.routerServer;
    botServer = started.botServer;

    const { session } = await login(started.routerAddress, member, UserRole.Member, memberAuth);
    const initialRevision = session.restore?.restorePackageRevision;

    expect(initialRevision).toBe('3.0.0');
    expect(session.restore?.restorePackage).toBeTruthy();

    const current = await login(started.routerAddress, member, UserRole.Member, memberAuth, {
      restorePackageRevision: initialRevision,
    });
    expect(current.session.restore).toBeUndefined();

    const previousClientWithPackage = await login(started.routerAddress, member, UserRole.Member, memberAuth, {
      hasRestorePackage: true,
    });
    expect(previousClientWithPackage.session.restore).toBeUndefined();

    const previousClientWithoutPackage = await login(started.routerAddress, member, UserRole.Member, memberAuth, {
      hasRestorePackage: false,
    });
    expect(previousClientWithoutPackage.session.restore?.restorePackage).toBeTruthy();

    routerDb.userInvitesTable.requestOperationsUpgrade(invite.id);

    const changed = await login(started.routerAddress, member, UserRole.Member, memberAuth, {
      restorePackageRevision: initialRevision,
    });
    const requestedRevision = changed.session.restore?.restorePackageRevision;
    expect(requestedRevision).toBe('3.1.0');

    const unchangedRequest = await login(started.routerAddress, member, UserRole.Member, memberAuth, {
      restorePackageRevision: requestedRevision,
    });
    expect(unchangedRequest.session.restore).toBeUndefined();
  });

  it('refreshes a member backup from router state while the bot is unavailable', async () => {
    routerDb = createDb('router-server-member-package-refresh-retry-');

    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//InviteMember');
    const memberAuth = member.derive('//upstream-operator-auth');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    routerDb.userInvitesTable.claimInvite(invite.id, member.address, memberAuth.address);
    const coupon = insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'offer-code-1',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      accountId: member.address,
      expirationTick: MiningFrames.calculateCurrentTickFromSystemTime() + 60,
    });

    const started = await startRouterServer(routerDb, () => ({ status: 503, body: { error: 'Bot is restarting.' } }), {
      adminOperatorAccountId: operator.address,
      restoreKey: `0x${'42'.repeat(32)}`,
    });
    routerServer = started.routerServer;
    botServer = started.botServer;

    const { session } = await login(started.routerAddress, member, UserRole.Member, memberAuth);

    expect(session.sessionId).toBeTruthy();
    expect(session.restore?.restorePackage).toBeTruthy();
    expect(session.restore?.bitcoinLockCoupons[0].coupon).toEqual(coupon);
  });

  it('serves only the fixed host report to an admin and recovers after atomic file replacement', async () => {
    routerDb = createDb('router-maintenance-');
    const dir = Fs.mkdtempSync(Path.join(os.tmpdir(), 'host-maintenance-'));
    const reportPath = Path.join(dir, 'status.json');
    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const started = await startRouterServer(routerDb, () => ({ status: 503, body: {} }), {
      adminOperatorAccountId: operator.address,
      maintenanceStatusPath: reportPath,
    });
    routerServer = started.routerServer;
    botServer = started.botServer;
    const url = 'http://' + started.routerAddress.host + ':' + started.routerAddress.port + '/server-maintenance';

    try {
      expect((await fetch(url)).status).toBe(401);
      const { session } = await login(started.routerAddress, operator);
      const adminUrl = withSessionId(url, session.sessionId);
      expect((await fetch(adminUrl)).status).toBe(503);

      const report = {
        osRelease: 'ID=ubuntu\nPRETTY_NAME="Ubuntu 24.04 LTS"\nVERSION_CODENAME=noble\n',
        ubuntuReleases: 'series,eol,eol-server\nnoble,2099-05-31,2099-05-31\nplucky,2026-01-15,\n',
        proVersion: '38ubuntu0~24.04',
        generatedAt: '2026-11-30T09:00:00Z',
        rebootRequired: true,
        updates: {
          _schema_version: 'v1',
          result: 'success',
          data: {
            attributes: {
              unattended_upgrades_running: true,
              unattended_upgrades_last_run: null,
              unattended_upgrades_disabled_reason: null,
            },
          },
        },
      };
      Fs.writeFileSync(reportPath, JSON.stringify(report));
      const response = await fetch(adminUrl + '&path=/etc/passwd');
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        osName: 'Ubuntu 24.04 LTS',
        updates: { data: { attributes: { unattended_upgrades_running: true } } },
        rebootRequired: true,
      });
      Fs.writeFileSync(
        reportPath,
        JSON.stringify({
          ...report,
          proVersion: '34ubuntu0',
          osRelease: 'ID=ubuntu\nPRETTY_NAME="Ubuntu 25.04"\nVERSION_CODENAME=plucky\n',
        }),
      );
      expect(await (await fetch(adminUrl)).json()).toMatchObject({
        support: 'ended',
        osName: 'Ubuntu 25.04',
        updates: null,
      });

      Fs.writeFileSync(Path.join(dir, 'next.json'), JSON.stringify({ ...report, rebootRequired: false }));
      Fs.renameSync(Path.join(dir, 'next.json'), reportPath);
      expect(await (await fetch(adminUrl)).json()).toMatchObject({ rebootRequired: false });

      const completed = {
        state: 'completed',
        invocation: 'check-one',
        checkedAt: '2026-11-30T10:00:00Z',
        packages: [{ name: 'example-lib', before: '1', after: '2' }],
      };
      const journal = 'ARGON_SECURITY_UPDATES ' + JSON.stringify(completed);
      const currentReport = {
        ...report,
        upgradeStamp: String(Date.parse('2026-11-30T07:00:00Z') / 1000),
        updates: {
          ...report.updates,
          data: {
            attributes: { ...report.updates.data.attributes, unattended_upgrades_last_run: '2026-11-30T08:00:00' },
          },
        },
        securityUpdates: {
          unit: 'LoadState=loaded\nActiveState=active\nSubState=running\nInvocationID=check-one',
          journal,
        },
      };
      Fs.writeFileSync(reportPath, JSON.stringify(currentReport));
      const completedResponse = await (await fetch(adminUrl)).json();
      expect(completedResponse).toMatchObject({
        securityUpdates: completed,
        updates: { data: { attributes: { unattended_upgrades_last_run: '2026-11-30T07:00:00.000Z' } } },
      });
      // The previous Desktop schema ignores the additive update-result fields.
      expect(
        ServerMaintenanceSchema.omit({ securityUpdates: true, securityUpdatesError: true }).parse(completedResponse),
      ).toMatchObject({ osName: 'Ubuntu 24.04 LTS', rebootRequired: true });

      const failed = { state: 'failed', invocation: 'check-two', packages: [], error: 'Package refresh failed' };
      Fs.writeFileSync(
        reportPath,
        JSON.stringify({
          ...currentReport,
          securityUpdates: {
            unit: 'LoadState=not-found',
            journal: 'ARGON_SECURITY_UPDATES ' + JSON.stringify(failed) + '\n' + journal,
          },
        }),
      );
      expect(await (await fetch(adminUrl)).json()).toMatchObject({
        securityUpdates: { ...failed, checkedAt: completed.checkedAt },
      });
      for (const observation of [
        { unit: '', journal: '', error: 'Could not read security update results. Retry Report.' },
        { ...currentReport.securityUpdates, journal: 'ARGON_SECURITY_UPDATES {invalid' },
      ]) {
        Fs.writeFileSync(reportPath, JSON.stringify({ ...currentReport, securityUpdates: observation }));
        const unavailable = ServerMaintenanceSchema.parse(await (await fetch(adminUrl)).json());
        expect(unavailable).toMatchObject({
          osName: 'Ubuntu 24.04 LTS',
          rebootRequired: true,
          securityUpdatesError: expect.any(String),
        });
        expect(unavailable.securityUpdates).toBeUndefined();
      }

      // A new router still serves an older collector's report without claiming Check now support.
      Fs.writeFileSync(reportPath, JSON.stringify(report));
      const olderReport = ServerMaintenanceSchema.parse(await (await fetch(adminUrl)).json());
      expect(olderReport.securityUpdates).toBeUndefined();
      expect(olderReport.securityUpdatesError).toBeUndefined();
      Fs.writeFileSync(reportPath, '{invalid');
      expect((await fetch(adminUrl)).status).toBe(503);
      Fs.writeFileSync(reportPath, JSON.stringify(report));
      expect((await fetch(adminUrl)).status).toBe(200);
    } finally {
      Fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires admin operator auth for invite management routes when auth is configured', async () => {
    routerDb = createDb('router-server-admin-auth-');

    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const started = await startRouterServer(
      routerDb,
      () => ({
        status: 200,
        body: [],
      }),
      {
        adminOperatorAccountId: operator.address,
        sessionTtlSeconds: 60,
      },
    );
    routerServer = started.routerServer;
    botServer = started.botServer;

    const unauthenticatedResponse = await requestJson(started.routerAddress, '/invites/create', {
      name: 'Casey',
      fromName: 'Operator One',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      expiresAfterTicks: 60,
    });
    expect(unauthenticatedResponse.status).toBe(401);

    const { session } = await login(started.routerAddress, operator);
    const authenticatedResponse = await fetch(
      withSessionId(`http://${started.routerAddress.host}:${started.routerAddress.port}/invites`, session.sessionId),
    );
    expect(authenticatedResponse.status).toBe(200);

    const verifyResponse = await fetch(
      withSessionId(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/auth/verify/admin`,
        session.sessionId,
      ),
    );
    expect(verifyResponse.status).toBe(204);
    expect(verifyResponse.headers.get('x-user-id')).toBe(operator.address);
    expect(verifyResponse.headers.get('x-user-role')).toBe(UserRole.AdminOperator);
  });

  it('accepts claimed members at member verifier routes without granting admin access', async () => {
    routerDb = createDb('router-server-member-auth-');

    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//InviteMember');
    const memberAuth = member.derive('//downstream-auth');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    routerDb.userInvitesTable.claimInvite(invite.id, member.address, memberAuth.address);

    const started = await startRouterServer(
      routerDb,
      () => ({
        status: 200,
        body: [],
      }),
      {
        adminOperatorAccountId: operator.address,
        sessionTtlSeconds: 60,
      },
    );
    routerServer = started.routerServer;
    botServer = started.botServer;

    const { session } = await login(started.routerAddress, member, UserRole.Member, memberAuth);
    const substrateVerifyResponse = await fetch(
      withSessionId(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/auth/verify/substrate`,
        session.sessionId,
      ),
    );
    expect(substrateVerifyResponse.status).toBe(204);
    expect(substrateVerifyResponse.headers.get('x-user-id')).toBe(member.address);
    expect(substrateVerifyResponse.headers.get('x-user-role')).toBe(UserRole.Member);

    const memberVerifyResponse = await fetch(
      withSessionId(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/auth/verify/member`,
        session.sessionId,
      ),
    );
    expect(memberVerifyResponse.status).toBe(204);

    const adminVerifyResponse = await fetch(
      withSessionId(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/auth/verify/admin`,
        session.sessionId,
      ),
    );
    expect(adminVerifyResponse.status).toBe(403);
    const maintenanceResponse = await fetch(
      withSessionId(
        'http://' + started.routerAddress.host + ':' + started.routerAddress.port + '/server-maintenance',
        session.sessionId,
      ),
    );
    expect(maintenanceResponse.status).toBe(403);

    const listResponse = await fetch(
      withSessionId(`http://${started.routerAddress.host}:${started.routerAddress.port}/invites`, session.sessionId),
    );
    expect(listResponse.status).toBe(403);
  });

  it('seals a Discord role claim for an accepted member session', async () => {
    routerDb = createDb('router-server-member-proof-');

    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//InviteMember');
    const memberAuth = member.derive('//downstream-auth');
    const operational = new Keyring({ type: 'sr25519' }).addFromUri('//MemberOperational');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    routerDb.userInvitesTable.claimInvite(invite.id, member.address, memberAuth.address);

    const handleBotRequest = vi.fn(
      (_request: BotRequest): BotResponse => ({
        status: 200,
        body: {
          genesisHash: `0x${'11'.repeat(32)}`,
          vaultId: 12,
          signature: '0xsignature',
        },
      }),
    );
    const started = await startRouterServer(routerDb, handleBotRequest, {
      adminOperatorAccountId: operator.address,
      sessionTtlSeconds: 60,
    });
    routerServer = started.routerServer;
    botServer = started.botServer;

    const baseUrl = `http://${started.routerAddress.host}:${started.routerAddress.port}`;
    const { session: memberSession } = await login(started.routerAddress, member, UserRole.Member, memberAuth);
    const roleClaim = {
      discordApplicationId: '123456789012345678',
      verificationCode: `ARGON-${'a'.repeat(32)}`,
      operationalAccountId: operational.address,
    };

    const response = await fetch(withSessionId(`${baseUrl}/auth/member-proof`, memberSession.sessionId), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JsonExt.stringify(roleClaim),
    });

    expect(response.status).toBe(200);
    const proof = JsonExt.parse<ITreasuryMemberSeal>(await response.text());
    expect(proof).toMatchObject({
      genesisHash: `0x${'11'.repeat(32)}`,
      vaultId: 12,
      signature: '0xsignature',
    });
    expect(handleBotRequest).toHaveBeenCalledOnce();
    expect(handleBotRequest).toHaveBeenCalledWith({
      method: 'POST',
      path: '/treasury-member-proofs/sign',
      body: roleClaim,
    });
  });

  it('requires a matching member session for member coupon routes', async () => {
    routerDb = createDb('router-server-member-coupon-auth-');

    mainchainMocks.getMainchainClient.mockRejectedValue(new Error('Mainchain is not needed before initialization'));

    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//InviteMember');
    const otherMember = new Keyring({ type: 'sr25519' }).addFromUri('//OtherInviteMember');
    const memberAuth = member.derive('//downstream-auth');
    const otherMemberAuth = otherMember.derive('//downstream-auth');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    routerDb.userInvitesTable.claimInvite(invite.id, member.address, memberAuth.address);

    const otherInvite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-2',
      name: 'Riley',
      fromName: 'Operator One',
    });
    routerDb.userInvitesTable.claimInvite(otherInvite.id, otherMember.address, otherMemberAuth.address);

    const listedCoupon = insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'offer-code-1',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      accountId: member.address,
      expirationTick: MiningFrames.calculateCurrentTickFromSystemTime() + 60,
    });

    const started = await startRouterServer(
      routerDb,
      request => {
        if (request.method === 'POST' && request.path === '/bitcoin-lock-fee-coupons/sign') {
          const body = request.body as {
            vaultId: number;
            beneficiary: string;
            requestedSatoshis: bigint;
            microgonsAtTargetPerBtc: bigint;
            feeDiscountMicrogons: bigint;
          };
          return {
            status: 200,
            body: {
              feeDiscount: body.feeDiscountMicrogons,
              securitizationSpaceToUnreserve: 0n,
              expiresAtFrame: 100n,
              nonce: 1n,
              signature: '0xsignature',
            },
          };
        }

        return {
          status: 404,
          body: { error: 'Not Found' },
        };
      },
      {
        adminOperatorAccountId: operator.address,
        sessionTtlSeconds: 60,
        mainNodeUrl: 'ws://mainchain.test',
      },
    );
    routerServer = started.routerServer;
    botServer = started.botServer;

    const { session } = await login(started.routerAddress, member, UserRole.Member, memberAuth);
    const { session: otherSession } = await login(started.routerAddress, otherMember, UserRole.Member, otherMemberAuth);

    const listUrl = `http://${started.routerAddress.host}:${started.routerAddress.port}/invites/me/bitcoin-lock-coupons`;
    const unauthenticatedListResponse = await fetch(listUrl);
    expect(unauthenticatedListResponse.status).toBe(401);

    const authenticatedListResponse = await fetch(withSessionId(listUrl, session.sessionId));
    expect(authenticatedListResponse.status).toBe(200);
    expect(JsonExt.parse<IListBitcoinLockCouponsResponse>(await authenticatedListResponse.text())).toEqual({
      bitcoinLockCoupons: [
        {
          coupon: listedCoupon,
          status: 'Open',
          expiresAt: expect.any(Date),
        },
      ],
    });

    insertCoupon(routerDb, {
      userId: invite.id,
      offerCode: 'fee-credit-1',
      vaultId: 12,
      maxSatoshis: 25_000n,
      estimatedGiftUsd: 16.25,
      btcPctFee: 2.5,
      feeCreditMicrogons: 1_000n,
      accountId: member.address,
      expirationTick: MiningFrames.calculateCurrentTickFromSystemTime() + 60,
    });
    const initializePath = '/bitcoin-lock-coupons/fee-credit-1/initialize';
    const initializeBody = {
      requestId: 'lock-2',
      requestedSatoshis: 10_000n,
      feeCreditMicrogons: 400n,
      ownerAccountId: member.address,
      ownerBitcoinPubkey: '03b28f34af9b5e623aa640f82bf9f09ffcc287d5826ac7ef84b96eddb71543fdae',
      microgonsAtTargetPerBtc: 125_000_000n,
    };

    const unauthenticatedInitializeResponse = await requestJson(started.routerAddress, initializePath, initializeBody);
    expect(unauthenticatedInitializeResponse.status).toBe(401);

    const mismatchedInitializeResponse = await requestJson(
      started.routerAddress,
      withSessionId(initializePath, otherSession.sessionId),
      initializeBody,
    );
    expect(mismatchedInitializeResponse.status).toBe(403);

    const authenticatedInitializeResponse = await requestJson(
      started.routerAddress,
      withSessionId(initializePath, session.sessionId),
      initializeBody,
    );
    expect(authenticatedInitializeResponse.status).toBe(200);
    const signedCoupon = JsonExt.parse<IInitializeBitcoinLockResponse>(await authenticatedInitializeResponse.text());
    expect(signedCoupon.execution).toMatchObject({
      type: 'FeeCoupon',
      requestId: 'lock-2',
      feeCoupon: {
        feeDiscount: 400n,
      },
    });
    expect(signedCoupon.bitcoinLock).toMatchObject({
      status: 'Prepared',
      originalFeeCreditMicrogons: 1_000n,
      pendingFeeCreditMicrogons: 400n,
      remainingFeeCreditMicrogons: 600n,
    });
  });

  it('lets a member request an operations upgrade once and lets the operator mark it complete', async () => {
    routerDb = createDb('router-server-operations-upgrade-request-');

    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//InviteMember');
    const memberAuth = member.derive('//downstream-auth');
    const operationalAccount = member.derive('//operational');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Casey',
      fromName: 'Operator One',
    });
    routerDb.userInvitesTable.claimInvite(invite.id, member.address, memberAuth.address);

    const loadOperationalAccounts = vi.fn(async (accountIds: string[]) =>
      accountIds.map(accountId => (accountId === operator.address ? { availableAccessCodes: 1 } : null)),
    );
    const atFinalizedHead = vi.fn().mockResolvedValue({
      query: {
        operationalAccounts: {
          operationalAccounts: { multi: loadOperationalAccounts },
        },
      },
    });
    mainchainMocks.getMainchainClient.mockResolvedValue({
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      rpc: { chain: { getFinalizedHead: vi.fn().mockResolvedValue('0xfinalized') } },
      at: atFinalizedHead,
      query: {},
    });

    const started = await startRouterServer(
      routerDb,
      () => ({
        status: 200,
        body: [],
      }),
      {
        adminOperatorAccountId: operator.address,
        sessionTtlSeconds: 60,
        mainNodeUrl: 'ws://mainchain.test',
      },
    );
    routerServer = started.routerServer;
    botServer = started.botServer;

    const { session: adminSession } = await login(started.routerAddress, operator);
    const { session: memberSession } = await login(started.routerAddress, member, UserRole.Member, memberAuth);

    const inviteResponse = await fetch(
      withSessionId(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/invites/me`,
        memberSession.sessionId,
      ),
    );
    expect(inviteResponse.status).toBe(200);
    expect(JsonExt.parse<IInviteResponse>(await inviteResponse.text()).invite.inviteCode).toBe(invite.inviteCode);

    const requestUpgradeUrl = withSessionId(
      `http://${started.routerAddress.host}:${started.routerAddress.port}/invites/me/request-operations-upgrade`,
      memberSession.sessionId,
    );
    const firstUpgradeRequest = await fetch(requestUpgradeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JsonExt.stringify(createRequestOperationsUpgradeBody(member, memberAuth, operationalAccount)),
    });
    expect(firstUpgradeRequest.status).toBe(200);
    const firstUpgradeBody = JsonExt.parse<{ operationsUpgradeRequestedAt: Date }>(await firstUpgradeRequest.text());
    expect(firstUpgradeBody.operationsUpgradeRequestedAt).toBeTruthy();

    const firstInviteState = routerDb.userInvitesTable.fetchByCode(invite.inviteCode)!;
    expect(firstInviteState.operationalAccountId).toBe(operationalAccount.address);
    expect(firstInviteState.operationsUpgradeRequestedAt?.toISOString()).toBe(
      firstUpgradeBody.operationsUpgradeRequestedAt.toISOString(),
    );
    expect(firstInviteState.operationsUpgradedAt).toBeFalsy();

    const secondUpgradeRequest = await fetch(requestUpgradeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JsonExt.stringify(createRequestOperationsUpgradeBody(member, memberAuth, operationalAccount)),
    });
    expect(secondUpgradeRequest.status).toBe(200);
    const secondUpgradeBody = JsonExt.parse<{ operationsUpgradeRequestedAt: Date }>(await secondUpgradeRequest.text());

    const secondInviteState = routerDb.userInvitesTable.fetchByCode(invite.inviteCode)!;
    expect(secondUpgradeBody.operationsUpgradeRequestedAt.toISOString()).toBe(
      firstUpgradeBody.operationsUpgradeRequestedAt.toISOString(),
    );
    expect(secondInviteState.operationsUpgradeRequestedAt?.toISOString()).toBe(
      firstUpgradeBody.operationsUpgradeRequestedAt.toISOString(),
    );

    const accessProof = createOperationalAccessProof(operator, operationalAccount.address);
    const markUpgradedResponse = await fetch(
      withSessionId(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/invites/${encodeURIComponent(invite.inviteCode)}/mark-operations-upgraded`,
        adminSession.sessionId,
      ),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JsonExt.stringify({
          signature: accessProof.signature,
        }),
      },
    );
    expect(markUpgradedResponse.status).toBe(200);
    const upgradedInvite = JsonExt.parse<IInviteResponse>(await markUpgradedResponse.text()).invite;
    expect(upgradedInvite.operationsUpgradeRequestedAt).toBeTruthy();
    expect(upgradedInvite.operationsUpgradedAt).toBeTruthy();
    expect(upgradedInvite.accessProof).toEqual(accessProof);

    const storedInvite = routerDb.userInvitesTable.fetchByCode(invite.inviteCode);
    expect(storedInvite?.operationsUpgradeRequestedAt).toBeTruthy();
    expect(storedInvite?.operationsUpgradedAt).toBeTruthy();
    expect(storedInvite?.operationsAccessProofSignature).toBe(accessProof.signature);
    expect(atFinalizedHead).toHaveBeenCalledWith('0xfinalized');
    expect(loadOperationalAccounts).toHaveBeenCalledWith([operator.address]);
  });

  it('allows both admin and member sessions to access Ethereum relay routes', async () => {
    routerDb = createDb('router-server-ethereum-relay-auth-');

    const operator = new Keyring({ type: 'sr25519' }).addFromUri('//RouterOperator');
    const member = new Keyring({ type: 'sr25519' }).addFromUri('//RelayMember');
    const memberAuth = member.derive('//downstream-auth');
    const invite = insertMemberInvite(routerDb, {
      inviteCode: 'member-invite-1',
      name: 'Relay Member',
      fromName: 'Operator One',
    });
    routerDb.userInvitesTable.claimInvite(invite.id, member.address, memberAuth.address);

    const relayStatus: IEthereumGatewayRelayStatus = {
      isReady: false,
      reason: 'Vault delegate cannot afford Ethereum gateway relay.',
    };
    const relayCatchUp: IEthereumGatewayCatchUpResponse = {
      outcome: 'Submitted',
      delegateAddress: '5RelayDelegate',
      argonTxHash: '0xrelaytx',
      extrinsicMethodJson: { section: 'crosschainTransfer', method: 'proveGatewayActivity' },
      txNonce: 3,
      txSubmittedAtBlockHeight: 44,
      txSubmittedAtTime: new Date('2026-05-13T16:00:00.000Z'),
      estimatedFee: 5n,
      throughGatewayActivityNonce: 7n,
    };

    const started = await startRouterServer(
      routerDb,
      request => {
        if (request.method === 'GET' && request.path === '/ethereum-relay-status') {
          return {
            status: 200,
            body: relayStatus,
          };
        }
        if (request.method === 'POST' && request.path === '/ethereum-relay-request') {
          return {
            status: 200,
            body: relayCatchUp,
          };
        }

        return {
          status: 404,
          body: { error: 'Not Found' },
        };
      },
      {
        adminOperatorAccountId: operator.address,
        sessionTtlSeconds: 60,
      },
    );
    routerServer = started.routerServer;
    botServer = started.botServer;

    const { session: adminSession } = await login(started.routerAddress, operator);
    const { session: memberSession } = await login(started.routerAddress, member, UserRole.Member, memberAuth);

    const unauthenticatedStatusResponse = await fetch(
      `http://${started.routerAddress.host}:${started.routerAddress.port}/ethereum-relay-status`,
    );
    expect(unauthenticatedStatusResponse.status).toBe(401);

    const adminStatusResponse = await fetch(
      withSessionId(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/ethereum-relay-status`,
        adminSession.sessionId,
      ),
    );
    expect(adminStatusResponse.status).toBe(200);
    expect(JsonExt.parse(await adminStatusResponse.text())).toEqual(relayStatus);

    const memberStatusResponse = await fetch(
      withSessionId(
        `http://${started.routerAddress.host}:${started.routerAddress.port}/ethereum-relay-status`,
        memberSession.sessionId,
      ),
    );
    expect(memberStatusResponse.status).toBe(200);
    expect(JsonExt.parse(await memberStatusResponse.text())).toEqual(relayStatus);

    const relayBody = {
      sourceChain: 'Ethereum',
      throughGatewayActivityNonce: 7n,
    };

    const unauthenticatedRequestResponse = await requestJson(
      started.routerAddress,
      '/ethereum-relay-request',
      relayBody,
    );
    expect(unauthenticatedRequestResponse.status).toBe(401);

    const adminRequestResponse = await requestJson(
      started.routerAddress,
      withSessionId('/ethereum-relay-request', adminSession.sessionId),
      relayBody,
    );
    expect(adminRequestResponse.status).toBe(200);
    expect(JsonExt.parse(await adminRequestResponse.text())).toEqual(relayCatchUp);

    const memberRequestResponse = await requestJson(
      started.routerAddress,
      withSessionId('/ethereum-relay-request', memberSession.sessionId),
      relayBody,
    );
    expect(memberRequestResponse.status).toBe(200);
    expect(JsonExt.parse(await memberRequestResponse.text())).toEqual(relayCatchUp);
  });
});

function createDb(prefix: string): RouterDb {
  const tempDir = Fs.mkdtempSync(Path.join(os.tmpdir(), prefix));
  const db = new RouterDb(Path.join(tempDir, 'router.sqlite'));
  db.migrate();
  return db;
}

async function startRouterServer(
  db: RouterDb,
  handleBotRequest: (request: BotRequest) => BotResponse | Promise<BotResponse>,
  options?: Omit<IRouterAuthServiceOptions, 'db' | 'memberRestore'> & {
    restoreKey?: string;
    localNodeUrl?: string;
    mainNodeUrl?: string;
    vaultOperatorAddress?: string;
    maintenanceStatusPath?: string;
  },
): Promise<{ routerAddress: IRouterAddress; routerServer: RouterServer; botServer: Http.Server }> {
  const {
    localNodeUrl = 'ws://local-mainchain.test',
    mainNodeUrl = 'ws://archive-mainchain.test',
    vaultOperatorAddress,
    maintenanceStatusPath,
    ...auth
  } = options ?? {};
  const botServer = Http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JsonExt.parse(rawBody) : undefined;
    const response = await handleBotRequest({
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      body,
    });

    res.statusCode = response.status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JsonExt.stringify(response.body));
  });
  await new Promise<void>(resolve => botServer.listen(0, resolve));
  const botAddress = botServer.address() as AddressInfo;

  const routerServer = new RouterServer({
    db,
    botInternalUrl: `http://127.0.0.1:${botAddress.port}`,
    port: 0,
    vaultOperatorAddress,
    auth: options ? auth : undefined,
    maintenanceStatusPath,
    localNodeUrl,
    mainNodeUrl,
  });
  routerServer.start();
  await routerServer.waitForListening();

  return {
    routerAddress: routerServer.getAddress(),
    routerServer,
    botServer,
  };
}

async function login(
  routerAddress: IRouterAddress,
  account: KeyringPair,
  role: RouterAuthRole = UserRole.AdminOperator,
  authAccount?: KeyringPair,
  restore?: Pick<IRouterAuthChallengeRequest, 'restorePackageRevision' | 'hasRestorePackage'>,
): Promise<{ session: IRouterAuthSessionResponse }> {
  const baseUrl = `http://${routerAddress.host}:${routerAddress.port}`;
  const challengeRequest: IRouterAuthChallengeRequest = {
    role,
    authAccountId: (authAccount ?? account).address,
  };
  Object.assign(challengeRequest, restore);
  const challengeResponse = await fetch(`${baseUrl}/auth/challenge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JsonExt.stringify(challengeRequest),
  });
  const challenge = JsonExt.parse<{
    role: RouterAuthRole;
    authAccountId: string;
    nonce: string;
    expiresAt: number;
  }>(await challengeResponse.text());
  const signature = signRouterAuthChallenge(authAccount ?? account, challenge);
  const sessionResponse = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JsonExt.stringify({ ...challenge, signature }),
  });
  const session = JsonExt.parse<IRouterAuthSessionResponse>(await sessionResponse.text());
  return { session };
}

function createOpenInviteBody(inviteCode: string, member: KeyringPair, authAccount: KeyringPair) {
  const authBindingExpiresAt = Date.now() + 60_000;
  const binding = {
    inviteCode,
    accountId: member.address,
    authAccountId: authAccount.address,
    expiresAt: authBindingExpiresAt,
  };

  return {
    defaultAccountId: member.address,
    authAccountId: authAccount.address,
    authBindingExpiresAt,
    authBindingSignature: signRouterAuthAccountBinding(member, binding),
  };
}

function createRequestOperationsUpgradeBody(
  member: KeyringPair,
  authAccount: KeyringPair,
  operationalAccount: KeyringPair,
) {
  const authBindingExpiresAt = Date.now() + 60_000;
  const binding = {
    accountId: member.address,
    operationalAccountId: operationalAccount.address,
    authAccountId: authAccount.address,
    expiresAt: authBindingExpiresAt,
  };

  return {
    operationalAccountId: operationalAccount.address,
    authBindingExpiresAt,
    authBindingSignature: signRouterAuthAccountBinding(member, binding),
  };
}

function insertMemberInvite(
  db: RouterDb,
  args: {
    inviteCode: string;
    name: string;
    fromName: string;
  },
) {
  const user = db.usersTable.insertUser({
    role: UserRole.Member,
    name: args.name,
  });

  return db.userInvitesTable.insertInvite(user.id, args.inviteCode, args.fromName);
}

function listMemberInvites(db: RouterDb) {
  return db.userInvitesTable.fetchByRole(UserRole.Member);
}

function insertCoupon(
  db: RouterDb,
  args: {
    userId: number;
    offerCode: string;
    vaultId: number;
    maxSatoshis: bigint;
    estimatedGiftUsd: number;
    btcPctFee: number;
    feeCreditMicrogons?: bigint;
    expiresAfterTicks?: number;
    expirationTick?: number;
    accountId?: string;
    createdAt?: Date;
  },
): IBitcoinLockCouponStatus['coupon'] {
  const createdAt = args.createdAt ?? new Date('2026-06-20T12:00:00.000Z');
  const coupon = db.bitcoinLockCouponsTable.restore({
    ...args,
    sequence: 1,
    expiresAfterTicks: args.expiresAfterTicks ?? 60,
    createdAt,
    updatedAt: createdAt,
  });
  return coupon;
}

function restoreSignedUse(db: RouterDb, couponId: number, requestId: string, nonce = 1n): void {
  const createdAt = new Date('2026-06-20T12:00:00.000Z');
  db.bitcoinLockCouponsTable.restoreUse(couponId, {
    requestId,
    status: 'Submitted',
    feeCreditMicrogons: 400n,
    requestedSatoshis: 10_000n,
    ownerAccountId: 'member-account',
    ownerBitcoinPubkey: '0x1234',
    microgonsAtTargetPerBtc: 75_000_000n,
    feeCoupon: {
      feeDiscount: 400n,
      securitizationSpaceToUnreserve: 0n,
      expiresAtFrame: 1_000n,
      nonce,
      signature: '0xsignature',
    },
    createdAt,
    updatedAt: createdAt,
  });
}

function requestJson(
  routerAddress: IRouterAddress,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`http://${routerAddress.host}:${routerAddress.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JsonExt.stringify(body),
  });
}

function withSessionId(path: string, sessionId: string): string {
  const url = new URL(path, 'http://localhost');
  url.searchParams.set('sessionId', sessionId);

  if (path.startsWith('http')) {
    return url.toString();
  }

  return `${url.pathname}${url.search}`;
}

function createCooperativeReleaseRequest(
  member: KeyringPair,
  releaseId = 'approved-return',
): IBitcoinCooperativeReleaseRequest {
  const request: IBitcoinCooperativeReleaseRequest = {
    version: 1,
    releaseId,
    ownerAccount: member.address,
    vaultId: 7,
    lockId: 42,
    createdAtArgonBlock: 123,
    utxoRef: { txid: `0x${'42'.repeat(32)}`, outputIndex: 0 },
    satoshis: 50_000n,
    toScriptPubkey: `0x0014${'12'.repeat(20)}`,
    destinationSatoshis: 49_000n,
    changeSatoshis: 0n,
    bitcoinNetworkFee: 1_000n,
    feeRatePerSatVb: 5n,
    expectedTransactionId: `0x${'24'.repeat(32)}`,
    requestSignature: '',
  };
  request.requestSignature = signBitcoinCooperativeReleaseRequest(member, request);
  return request;
}
