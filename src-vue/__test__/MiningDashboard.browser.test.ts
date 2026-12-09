import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { encodeAddress } from '@polkadot/util-crypto';
import {
  JsonExt,
  MoveFrom,
  MoveTo,
  NetworkConfig,
  type ArgonApi,
  type BiddingCalculator,
  type IBiddingRules,
  type IBotApiMethod,
  type IHistoryFile,
  type IBotState,
  type IMiningBiddingRulesRequest,
  type IMiningCapitalRequest,
  createDeferred,
} from '@argonprotocol/apps-core';
import type { BlockWatch } from '@argonprotocol/apps-core/src/BlockWatch.ts';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { History } from '../../bot/src/History.ts';
import { MiningActivities } from '../../bot/src/MiningActivities.ts';
import { Storage } from '../../bot/src/Storage.ts';
import type { getBot } from '../stores/startup.ts';
import type { getConfig } from '../stores/config.ts';
import type { getMyMiningSeats } from '../stores/myMiningSeats.ts';
import type { getBlockWatch } from '../stores/mainchain.ts';
import type { useWallets } from '../stores/wallets.ts';
import type { IAllocationChange } from '../lib/txs/Balance.transfer.ts';
import type { MoveCapital } from '../lib/MoveCapital.ts';
import type { TransactionTracker } from '../lib/TransactionTracker.ts';
import { createTestDb } from './helpers/db.ts';

declare global {
  interface Window {
    miningActivitiesRpc(payload: string): Promise<string>;
    miningCapitalSql(payload: string): Promise<string>;
    miningCapitalRpc(payload: string): Promise<string>;
    miningCapitalRetryFixture: {
      capital: MoveCapital;
      tracker: TransactionTracker;
      failPreparation: boolean;
      finalize: () => void;
    };
    miningSeatValueFixture: Pick<Window['miningDashboardFixture'], 'bot' | 'calculator' | 'config'>;
    miningSeatHistoryFixture: {
      seats: ReturnType<typeof getMyMiningSeats>;
      releaseSeatHistory?: () => void;
      historyRequests: number;
      liveSeatRefreshes: number;
    };
    miningDashboardFixture: {
      bot: ReturnType<typeof getBot>;
      config: ReturnType<typeof getConfig>;
      calculator: BiddingCalculator;
      seats: ReturnType<typeof getMyMiningSeats>;
      blockWatch: ReturnType<typeof getBlockWatch>;
      client: Awaited<ReturnType<ReturnType<typeof getBot>['getClient']>>;
      wallets: ReturnType<typeof useWallets>;
      savedRules?: string;
      originalRules?: string;
      rejectSettingsLoad?: () => void;
      rejectProjectionUpload?: () => void;
      failNextCapitalRead?: (message: string) => void;
      rejectCapitalRead?: () => void;
      openCapital?: () => void;
    };
    miningPriceHistoryFixture: {
      bot: ReturnType<typeof getBot>;
      seats: ReturnType<typeof getMyMiningSeats>;
      blockWatch: ReturnType<typeof getBlockWatch>;
      client: Awaited<ReturnType<ReturnType<typeof getBot>['getClient']>>;
      releaseHistory?: () => Promise<void>;
    };
  }
}

describe('Mining dashboard', () => {
  let server: ChildProcess;
  let browser: Browser;
  let page: Page;
  let baseUrl: string;
  const activityStores: { storage: Storage; directory: string }[] = [];

  beforeAll(async () => {
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', resolve);
    });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('No local preview port');
    const port = address.port;
    await new Promise<void>((resolve, reject) => listener.close(error => (error ? reject(error) : resolve())));
    baseUrl = `http://127.0.0.1:${port}`;

    server = spawn(process.execPath, ['node_modules/.bin/storybook', 'dev', '-p', String(port), '--ci', '--no-open'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: { ...process.env, STORYBOOK: 'true' },
      stdio: 'pipe',
    });
    let output = '';
    server.stdout?.on('data', data => {
      output = (output + data).slice(-4000);
    });
    server.stderr?.on('data', data => {
      output = (output + data).slice(-4000);
    });
    const deadline = Date.now() + 60_000;
    while (true) {
      if (server.exitCode !== null || Date.now() > deadline) throw new Error(`Storybook did not start: ${output}`);
      try {
        const response = await fetch(`${baseUrl}/index.json`, { signal: AbortSignal.timeout(1000) });
        if (response.ok) break;
      } catch {
        // The owned local preview is still starting.
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    browser = await chromium.launch({ headless: true });
  }, 90_000);

  afterAll(async () => {
    await browser?.close();
    server?.kill('SIGTERM');
  });

  beforeEach(async ({ task }) => {
    page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const storyId = task.name.includes('today’s high bid')
      ? 'your-current-bid-range--calculated'
      : 'mining-overview--owned-seat-portfolio';
    await page.goto(`${baseUrl}/iframe.html?id=${storyId}&viewMode=story`, {
      timeout: 30_000,
    });
    await page.getByTestId('MiningDashboard').waitFor({ timeout: 30_000 });
    await page.evaluate(async () => {
      // Keep these imports in the browser runtime instead of Vitest's server module loader.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const startup = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const mainchain = await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const configStore = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const walletStore = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const miningSeats = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const fixture: Window['miningDashboardFixture'] = {
        bot: startup.getBot(),
        config: configStore.getConfig(),
        calculator: mainchain.getBiddingCalculator(),
        seats: miningSeats.getMyMiningSeats(),
        blockWatch: mainchain.getBlockWatch(),
        client: await startup.getBot().getClient(),
        wallets: walletStore.useWallets(),
      };
      window.miningDashboardFixture = fixture;
      Object.assign(fixture.calculator.data, {
        microgonsToMineThisSeat: 1_100_000n,
        micronotsToMineThisSeat: 0n,
        currentMicronotsForBid: 0n,
        allowedBidIncrementMicrogons: 1_000n,
      });
      // Establish the ceiling while the portfolio still has its initial owned bids.
      fixture.bot.state!.maximumBidMicrogonsPerSeat = 1_900_000n;
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      fixture.bot.state!.winningBids = [
        { address: '5SyntheticHigherBid', bidPosition: 0, microgonsPerSeat: 1_500_000n },
        { address: '5SyntheticLowestBid', bidPosition: 1, microgonsPerSeat: 900_000n },
      ];
      fixture.config.biddingRules = {
        ...fixture.config.biddingRules,
        minimumTenDayReturnPct: 50,
        argonCirculationGrowthPctMin: 0,
        argonCirculationGrowthPctMax: 0,
        argonotPriceChangePctMin: 0,
        argonotPriceChangePctMax: 0,
      };
    });
  });

  afterEach(async () => {
    await page?.close();
    for (const { storage, directory } of activityStores.splice(0)) {
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  async function connectMiningServer({ rejectFirst = false, holdFirst = false } = {}) {
    const directory = await mkdtemp(Path.join(tmpdir(), 'mining-ui-activities-'));
    const storage = new Storage(directory);
    activityStores.push({ storage, directory });
    const activities = new MiningActivities(storage);
    const originalRules = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      return JsonExt.stringify(window.miningDashboardFixture.config.biddingRules);
    });
    await activities.initializeRules(JsonExt.parse(originalRules));
    const gate = createDeferred<void>();
    let saves = 0;
    await page.exposeFunction('miningActivitiesRpc', async (payload: string) => {
      const { method, request, facts, calculatedMaximum } = JsonExt.parse<{
        method: string;
        request: IMiningBiddingRulesRequest;
        facts: IBotState;
        calculatedMaximum: bigint;
      }>(payload);
      if (method === '/mining-activities') return JsonExt.stringify(await activities.snapshot());
      if (method !== '/mining-bidding-rules') throw new Error('Unexpected mining request');
      saves += 1;
      if (saves === 1 && holdFirst) await gate.promise;
      if (saves === 1 && rejectFirst) {
        await activities.failBidSave(request.frameId, 'Synthetic upload unavailable. Please try again.');
        throw new Error('Synthetic upload unavailable. Please try again.');
      }
      const prior = await activities.snapshot();
      if (prior.biddingRulesRevision !== request.expectedRevision)
        return JsonExt.stringify({ accepted: false, activities: prior });
      const prices = MiningActivities.previousPrices(facts);
      const previous = prior.biddingRules!;
      const rules = request.biddingRules;
      const minimumBid = rules.lowBidOverride?.frameId === request.frameId ? rules.lowBidOverride.microgonsPerSeat : 0n;
      const maximumBid =
        rules.highBidOverride?.frameId === request.frameId ? rules.highBidOverride.microgonsPerSeat : calculatedMaximum;
      // The financial worker is the external boundary here; its actual handoff/retry is verified in MiningActivities.test.
      return JsonExt.stringify({
        accepted: true,
        activities: await activities.acceptRules({
          rules,
          frameId: request.frameId,
          minimumBid,
          maximumBid: maximumBid < minimumBid ? minimumBid : maximumBid,
          policyPending: false,
          previousMinimum:
            previous.lowBidOverride?.frameId === request.frameId
              ? previous.lowBidOverride.microgonsPerSeat
              : prices.minimum,
          previousMaximum:
            previous.highBidOverride?.frameId === request.frameId
              ? previous.highBidOverride.microgonsPerSeat
              : prices.maximum,
        }),
      });
    });
    await page.evaluate(
      async snapshotJson => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { JsonExt, BiddingCalculator, createTypedEventEmitter } =
          await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
        const { bot, client, config, calculator } = window.miningDashboardFixture;
        const { getMoveCapital } =
          await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
        Object.assign(getMoveCapital(), {
          events: createTypedEventEmitter(),
          getMiningCapitalRequest: () => undefined,
        });
        Object.defineProperty(bot, 'config', { value: config, configurable: true });
        bot.miningActivities = JsonExt.parse(snapshotJson);
        Object.defineProperty(bot, 'moveCapital', { value: getMoveCapital(), configurable: true });
        const fetch: (...args: Parameters<typeof client.fetch>) => ReturnType<typeof client.fetch> =
          client.fetch.bind(client);
        client.fetch = (async (...args: Parameters<typeof client.fetch>) => {
          if (args[0] === '/mining-activities' || args[0] === '/mining-bidding-rules') {
            const rules = (args[1] as IMiningBiddingRulesRequest | undefined)?.biddingRules ?? config.biddingRules;
            const policy = new BiddingCalculator(calculator.data, rules);
            policy.calculateBidAmounts();
            const result = JsonExt.parse<{ activities?: import('@argonprotocol/apps-core').IMiningActivities }>(
              await window.miningActivitiesRpc(
                JsonExt.stringify({
                  method: args[0],
                  request: args[1],
                  facts: bot.state,
                  calculatedMaximum: policy.maximumBidAmount,
                }),
              ),
            );
            if (args[0] === '/mining-bidding-rules')
              window.miningDashboardFixture.savedRules = JsonExt.stringify(result.activities!.biddingRules);
            return result;
          }
          return fetch(...args);
        }) as typeof client.fetch;
      },
      JsonExt.stringify(await activities.snapshot()),
    );
    const publish = async (observe = false) => {
      if (observe) {
        const facts = await page.evaluate(() => window.miningDashboardFixture.bot.state!);
        await activities.observeBids({ facts, blockNumber: facts.botLastActiveBlockNumber, finalized: true });
      }
      await page.evaluate(
        async snapshotJson => {
          // eslint-disable-next-line @typescript-eslint/no-implied-eval
          const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
          const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
          const { bot } = window.miningDashboardFixture;
          bot.updateState({ ...bot.state!, miningActivities: JsonExt.parse(snapshotJson) });
        },
        JsonExt.stringify(await activities.snapshot()),
      );
    };
    return { activities, publish, release: () => gate.resolve() };
  }

  async function publishPendingCapitalTransfer(
    operation: Pick<IAllocationChange, 'id' | 'miningActivityRevision' | 'legs'>,
  ) {
    // Published transaction receipts are the external boundary; keep the real transaction and dashboard selectors.
    return await page.evaluate(async operation => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { TxResult, MoveFrom, MoveTo } =
        await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const { TransactionInfo } = await browserImport<typeof import('../lib/TransactionInfo.ts')>(
        '/src-vue/lib/TransactionInfo.ts',
      );
      const { ExtrinsicType, TransactionStatus } = await browserImport<typeof import('../lib/db/TransactionsTable.ts')>(
        '/src-vue/lib/db/TransactionsTable.ts',
      );
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { wallets } = window.miningDashboardFixture;
      const createdAt = new Date();
      const leg = operation.legs[0];
      const id = (getMoveCapital().data.latestAllocationChange?.tx.id ?? 98) + 1;
      const hash = '0x' + id.toString(16).padStart(64, '0');
      const microgons = leg.assetsToMove.ARGN ?? 0n;
      const accountAddress =
        leg.moveFrom === MoveFrom.MiningBot ? wallets.miningBotWallet.address : wallets.defaultArgonWallet.address;
      const txInfo = new TransactionInfo<import('../lib/txs/Balance.transfer.ts').ITransactionMoveMetadata>({
        tx: {
          id,
          status: TransactionStatus.Submitted,
          extrinsicType: ExtrinsicType.Transfer,
          extrinsicHash: hash,
          extrinsicMethodJson: {},
          accountAddress,
          metadataJson: {
            ...leg,
            allocationChange: {
              ...operation,
              targetMicrogons:
                wallets.totalMiningMicrogons + (leg.moveTo === MoveTo.MiningBot ? microgons : -microgons),
              targetMicronots: wallets.totalMiningMicronots,
              legIndex: 0,
              wallets: {
                sourceAddress: wallets.defaultArgonWallet.address,
                allocatedAddress: wallets.miningBotWallet.address,
              },
            },
          },
          submittedAtTime: createdAt,
          submittedAtBlockHeight: 24_004,
          submissionErrorJson: undefined,
          txTip: 0n,
          txFeePlusTip: undefined,
          blockHeight: undefined,
          blockHash: undefined,
          blockTime: undefined,
          blockExtrinsicIndex: undefined,
          blockExtrinsicEventsJson: [],
          blockExtrinsicErrorJson: undefined,
          finalizedHeadHeight: undefined,
          finalizedHeadTime: undefined,
          isFinalized: false,
          createdAt,
          updatedAt: createdAt,
        },
        txResult: new TxResult({
          signedHash: hash,
          method: {},
          submittedTime: createdAt,
          submittedAtBlockNumber: 24_004,
          accountAddress,
          nonce: id,
        }),
      });
      const capital = getMoveCapital();
      capital.data.latestAllocationChange = txInfo;
      capital.data.pendingAllocationChange = txInfo;
      return txInfo.tx.extrinsicHash;
    }, operation);
  }

  it.each([
    { width: 1200, addedBlocks: 1, missingLatestBlock: false },
    { width: 1800, addedBlocks: 1, missingLatestBlock: false },
    { width: 1200, addedBlocks: 2, missingLatestBlock: false },
    { width: 1800, addedBlocks: 2, missingLatestBlock: false },
    { width: 1200, addedBlocks: 1, missingLatestBlock: true },
  ])(
    'slides $addedBlocks blocks at $width px with missing latest block: $missingLatestBlock',
    async ({ width, addedBlocks, missingLatestBlock }) => {
      await page.setViewportSize({ width, height: 900 });
      const strip = page.getByTestId('RecentBlocks');
      const cards = strip.locator('article');
      await expect.poll(() => cards.count()).toBe(7);
      expect(await page.getByText('Revenue Growth Over Time', { exact: true }).count()).toBe(0);
      expect(await cards.evaluateAll(items => items.map(item => item.getAttribute('data-block-number')))).toEqual([
        '23998',
        '23999',
        '24000',
        '24001',
        '24002',
        '24003',
        '24004',
      ]);
      if (missingLatestBlock) {
        await page.evaluate(async () => {
          // A failed external event read publishes six readable cards; the next head retries it.
          // eslint-disable-next-line @typescript-eslint/no-implied-eval
          const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
          const { getBlockWatch } =
            await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
          const watch = getBlockWatch();
          (watch.getEvents as Mock<typeof watch.getEvents>).mockRejectedValueOnce(
            new Error('Synthetic unavailable block'),
          );
          const previous = watch.bestBlockHeader;
          const header = {
            ...previous,
            blockNumber: previous.blockNumber + 1,
            blockHash: '0xsyntheticUnavailableBlock',
            parentHash: previous.blockHash,
            blockTime: Date.now(),
          };
          watch.latestHeaders.push(header);
          Object.assign(watch, { bestBlockHeader: header });
          watch.events.emit('best-blocks', [header]);
        });
        await expect.poll(() => cards.count()).toBe(6);
        expect(await strip.getByRole('status').innerText()).toContain('Some block details are unavailable.');
      }
      const newestBlockNumber = 24004 + Number(missingLatestBlock) + addedBlocks;
      await strip.evaluate(async element => {
        await Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished));
      });
      const existing = strip.locator('[data-block-number="24003"]');
      const before = await existing.boundingBox();
      expect(await existing.innerText()).toContain('5.45');
      expect(await existing.innerText()).toContain('4.9');
      expect(await existing.locator('dd').last().innerText()).toBe('8');
      const motion = await page.evaluate(
        async ({ addedBlocks, newestBlockNumber }) => {
          // Only the external chain boundary is synthetic; the feed, store and Vue transitions are real.
          // eslint-disable-next-line @typescript-eslint/no-implied-eval
          const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
          const { getBlockWatch } =
            await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
          const strip = document.querySelector('[data-testid="RecentBlocks"]')!;
          const positions = () =>
            Array.from(strip.querySelectorAll('article'), element => element.getBoundingClientRect().x);
          const before = positions();
          const inserted = new Promise<void>(resolve => {
            const observer = new MutationObserver(() => {
              if (!strip.querySelector(`[data-block-number="${newestBlockNumber}"]`)) return;
              observer.disconnect();
              resolve();
            });
            observer.observe(strip, { childList: true, subtree: true });
          });
          const watch = getBlockWatch();
          const previous = watch.bestBlockHeader;
          const headers = Array.from({ length: addedBlocks }, (_, index) => ({
            ...previous,
            blockNumber: previous.blockNumber + index + 1,
            blockHash: `0xsyntheticNewestBlock${index}`,
            parentHash: index === 0 ? previous.blockHash : `0xsyntheticNewestBlock${index - 1}`,
            blockTime: Date.now(),
          }));
          watch.latestHeaders.push(...headers);
          const latestHeader = headers.at(-1)!;
          Object.assign(watch, { bestBlockHeader: latestHeader });
          watch.events.emit('best-blocks', [...headers.slice(0, -1), latestHeader]);
          await inserted;
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

          // Preserve native start offsets so a late-entering card cannot pass by being synchronized by the test.
          const animations = strip.getAnimations({ subtree: true });
          await Promise.all(animations.map(animation => animation.ready));
          const isAnimating = animations.some(animation => animation.playState === 'running');
          const tracks = animations.map(animation => ({
            animation,
            start: Number(animation.startTime),
            duration: Number(animation.effect!.getComputedTiming().duration),
          }));
          const start = Math.min(...tracks.map(track => track.start));
          const duration = Math.max(...tracks.map(track => track.start - start + track.duration));
          for (const animation of animations) animation.pause();
          const frames = [0, 0.25, 0.5, 0.75, 0.99].map(progress => {
            for (const track of tracks) {
              track.animation.currentTime = start + duration * progress - track.start;
            }
            return positions();
          });
          for (const animation of animations) animation.finish();
          return { before, frames, isAnimating };
        },
        { addedBlocks, newestBlockNumber },
      );
      expect(motion.isAnimating).toBe(true);
      expect(motion.frames[2][0]).toBeLessThan(motion.before[0]);
      const cardSpacing = motion.before[1] - motion.before[0];
      for (const frame of motion.frames) {
        expect(frame).toHaveLength(7 + addedBlocks);
        // The outgoing card must leave to the left, never cross the surviving cards.
        expect(frame[0]).toBeLessThanOrEqual(motion.before[0] + 1);
        for (let index = 1; index < frame.length; index++) {
          expect(Math.abs(frame[index] - frame[index - 1] - cardSpacing)).toBeLessThan(1);
        }
      }
      await expect.poll(() => cards.last().getAttribute('data-block-number')).toBe(String(newestBlockNumber));
      await expect.poll(() => cards.count()).toBe(7);
      await expect
        .poll(async () => (await existing.boundingBox())!.x)
        .toBeLessThan(before!.x - 200 * (addedBlocks + Number(missingLatestBlock)));
      const viewport = await strip.boundingBox();
      const newest = await cards.last().boundingBox();
      expect(newest!.x + newest!.width).toBeLessThanOrEqual(viewport!.x + viewport!.width);
      expect(newest!.width).toBe(224);
      expect(newest!.x).toBeGreaterThan((await existing.boundingBox())!.x);
      const [oldestVisibleFraction, newestVisibleFraction] = await cards.evaluateAll(elements =>
        Promise.all(
          [elements[0], elements.at(-1)!].map(
            element =>
              new Promise<number>(resolve => {
                const observer = new IntersectionObserver(([entry]) => {
                  observer.disconnect();
                  resolve(entry.intersectionRatio);
                });
                observer.observe(element);
              }),
          ),
        ),
      );
      expect(oldestVisibleFraction).toBeLessThan(1);
      expect(newestVisibleFraction).toBeCloseTo(1, 2);
      expect(await cards.evaluateAll(items => items.map(item => item.getAttribute('data-block-number')))).toEqual(
        Array.from({ length: 7 }, (_, index) => String(newestBlockNumber - 6 + index)),
      );
    },
  );

  it.each(['another head', 'seat data refresh'])(
    'keeps card spacing when %s arrives during an active slide',
    async update => {
      const strip = page.getByTestId('RecentBlocks');
      await expect.poll(() => strip.locator('article').count()).toBe(7);
      await strip.evaluate(async element => {
        await Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished));
      });
      const playback = await page.evaluate(async update => {
        // The real feed publishes both snapshots; only their external headers/events are synthetic.
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getBlockWatch } =
          await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
        const watch = getBlockWatch();
        const strip = document.querySelector('[data-testid="RecentBlocks"]')!;
        const positions = () =>
          Array.from(strip.querySelectorAll('article'), element => element.getBoundingClientRect().x);
        const before = positions();
        const announce = (number: number) => {
          const previous = watch.bestBlockHeader;
          const header = {
            ...previous,
            blockNumber: number,
            blockHash: `0xsyntheticOverlapping${number}`,
            parentHash: previous.blockHash,
            blockTime: Date.now(),
          };
          watch.latestHeaders.push(header);
          Object.assign(watch, { bestBlockHeader: header });
          watch.events.emit('best-blocks', [header]);
        };
        announce(24005);
        await new Promise<void>(resolve => setTimeout(resolve, 100));
        if (update === 'another head') {
          announce(24006);
        } else {
          const { bot, seats } = window.miningDashboardFixture;
          const client = await bot.getClient();
          const detail = await client.fetch('/mining-frame', seats.latestFrameId);
          (client.fetch as Mock<typeof client.fetch>).mockResolvedValue(structuredClone(detail));
          (bot.getClient as Mock<typeof bot.getClient>).mockResolvedValue(client);
          seats.financialRevision = (seats.financialRevision ?? 0) + 1;
        }
        const frames: number[][] = [];
        const start = performance.now();
        await new Promise<void>(resolve => {
          const sample = () => {
            frames.push(positions());
            if (performance.now() - start < 1100) requestAnimationFrame(sample);
            else resolve();
          };
          requestAnimationFrame(sample);
        });
        return { before, frames };
      }, update);
      const cardSpacing = playback.before[1] - playback.before[0];
      expect(playback.frames.some(frame => frame.length > 7)).toBe(true);
      for (const frame of playback.frames) {
        for (let index = 1; index < frame.length; index++) {
          expect(Math.abs(frame[index] - frame[index - 1] - cardSpacing)).toBeLessThan(1);
        }
      }
      expect(
        await strip
          .locator('article')
          .evaluateAll(elements => elements.map(element => element.getAttribute('data-block-number'))),
      ).toEqual(
        update === 'another head'
          ? ['24000', '24001', '24002', '24003', '24004', '24005', '24006']
          : ['23999', '24000', '24001', '24002', '24003', '24004', '24005'],
      );
    },
  );

  it('projects today’s high bid seats and returns while stepping across current auction cutoffs', async () => {
    await page.evaluate(() => {
      document.querySelector('main')!.removeAttribute('inert');
      document.querySelector('[data-testid="MiningHighBidOverlay"]')!.removeAttribute('inert');
      const { bot, wallets } = window.miningDashboardFixture;
      bot.state!.winningBids = [
        { address: '5SyntheticHigherBid', bidPosition: 0, microgonsPerSeat: 600_000n },
        { address: '5SyntheticMiddleBid', bidPosition: 1, microgonsPerSeat: 550_000n },
        { address: '5SyntheticLowestBid', bidPosition: 2, microgonsPerSeat: 500_000n },
      ];
      bot.state!.auctionSnapshot = {
        frameId: 120,
        blockNumber: 24_004,
        seatCount: 3,
        seatGoal: 3,
        bidIncrement: 1_000n,
        minimumBid: 0n,
        micronotsPerSeat: 10_000n,
        availableMinerCount: 3,
        paidBids: [],
        fundedMicrogons: 0n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [2_000_000n, 900_000n, 500_000n],
        isBiddingOpen: true,
      };
      wallets.miningBotWallet.availableMicrogons = 10_000_000n;
      wallets.miningBotWallet.availableMicronots = 30_000n;
    });
    const overlay = page.getByTestId('MiningHighBidOverlay');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: "Set today's high bid", exact: true }).click();
    const amount = overlay.getByTestId('MiningHighBid.amount').getByTestId('input-number');
    const seats = overlay.getByTestId('MiningHighBid.seats');
    const tdr = overlay.getByTestId('MiningHighBid.tdr');
    const apy = overlay.getByTestId('MiningHighBid.apy');
    const add = overlay.getByRole('button', { name: '+ Seat', exact: true });
    const remove = overlay.getByRole('button', { name: '- Seat', exact: true });
    const fundingAlert = overlay.getByTestId('MiningHighBid.fundingAlert');
    await expect.poll(() => amount.innerText()).toBe('0.633');
    await expect.poll(() => seats.innerText()).toBe('1–1');
    await expect.poll(() => tdr.innerText()).toBe('50.1%');
    expect(await fundingAlert.count()).toBe(0);
    await add.click();
    await expect.poll(() => amount.innerText()).toBe('0.901');
    await expect.poll(() => seats.innerText()).toBe('1–2');
    await expect.poll(() => tdr.innerText()).toBe('9.89%');
    await expect.poll(() => apy.innerText()).toBe('3,026%');
    await remove.click();
    await expect.poll(() => amount.innerText()).toBe('0.90');
    await expect.poll(() => seats.innerText()).toBe('1–1');
    await remove.click();
    await expect.poll(() => amount.innerText()).toBe('0.50');
    await expect.poll(() => seats.innerText()).toBe('0–0');
    expect(await remove.isDisabled()).toBe(true);
    await add.click();
    await expect.poll(() => amount.innerText()).toBe('0.501');
    await expect.poll(() => seats.innerText()).toBe('1–1');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.auctionSnapshot!.rivalMaximums = [2_000_000n, 1_100_000n, 500_000n];
    });
    await add.click();
    await expect.poll(() => amount.innerText()).toBe('1.101');
    await expect.poll(() => seats.innerText()).toBe('1–2');
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicronots = 20_000n;
    });
    expect(await add.isEnabled()).toBe(true);
    await add.click();
    await expect.poll(() => amount.innerText()).toBe('2.001');
    await expect.poll(() => seats.innerText()).toBe('1–3');
    expect(await add.isDisabled()).toBe(true);
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicrogons = 1_200_000n;
    });
    await expect.poll(() => seats.innerText()).toBe('1–3');
    expect(await overlay.getByRole('button', { name: 'Save Bids', exact: true }).isEnabled()).toBe(true);
    await overlay.getByRole('button', { name: 'Default', exact: true }).click();
    await expect.poll(() => amount.innerText()).toBe('0.633');
    await expect.poll(() => fundingAlert.count()).toBe(0);
    await page.evaluate(() => {
      const wallet = window.miningDashboardFixture.wallets.miningBotWallet;
      wallet.availableMicrogons = 0n;
      wallet.availableMicronots = 0n;
    });
    await expect.poll(() => seats.innerText()).toBe('0–1');
    expect(await add.isEnabled()).toBe(true);
    await add.click();
    await expect.poll(() => seats.innerText()).toBe('0–2');
    await expect.poll(() => amount.innerText()).toBe('1.101');
    expect(await add.isEnabled()).toBe(true);
    await add.click();
    await expect.poll(() => seats.innerText()).toBe('0–3');
    await expect.poll(() => amount.innerText()).toBe('2.001');
    await page.evaluate(() => {
      const wallet = window.miningDashboardFixture.wallets.miningBotWallet;
      // Add capital without remounting the overlay; the lower bound must recover.
      wallet.availableMicrogons = 6_313_000n;
      wallet.availableMicronots = 30_000n;
    });
    await expect.poll(() => fundingAlert.count()).toBe(0);
    expect(await seats.innerText()).toBe('1–3');
    await overlay.getByRole('button', { name: 'Default', exact: true }).click();
    await expect.poll(() => amount.innerText()).toBe('0.633');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.auctionSnapshot!.rivalMaximums = [2_000_000n, 900_000n, 900_000n];
    });
    await expect.poll(() => seats.innerText()).toBe('0–0');
    await add.click();
    await expect.poll(() => amount.innerText()).toBe('0.901');
    await expect.poll(() => seats.innerText()).toBe('2–2');
    await remove.click();
    await expect.poll(() => amount.innerText()).toBe('0.90');
    await expect.poll(() => seats.innerText()).toBe('0–0');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.auctionSnapshot!.rivalMaximums = [2_000_000n, 1_100_000n, 500_000n];
    });
    await overlay.getByRole('button', { name: 'Default', exact: true }).click();
    await expect.poll(() => amount.innerText()).toBe('0.633');
    await overlay.getByTestId('MiningLowBid.mode').click();
    await page.getByRole('option', { name: 'Custom Price', exact: true }).click();
    await overlay.getByTestId('MiningLowBid.amount').getByTestId('input-number').fill('1.2');
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicrogons = 0n;
    });
    await expect.poll(() => amount.innerText()).toBe('1.20');
    await expect.poll(() => seats.innerText()).toBe('0–2');
    expect(await fundingAlert.count()).toBe(0);
    // At the 1.20 low bid, one seat costs 1.20 + 0.10 fees + the 0.01 reserve.
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicrogons = 1_310_000n;
    });
    await expect.poll(() => seats.innerText()).toBe('1–2');
    await overlay.getByTestId('MiningLowBid.amount').getByTestId('input-number').fill('1.3');
    await expect.poll(() => seats.innerText()).toBe('0–2');
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicrogons = 2_810_000n;
    });
    await expect.poll(() => seats.innerText()).toBe('2–2');
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicronots = 10_000n;
    });
    await expect.poll(() => seats.innerText()).toBe('1–2');
    expect(await remove.isDisabled()).toBe(true);
    const boxes = await overlay.locator('dl > div').all();
    const save = (await overlay.getByRole('button', { name: 'Save Bids', exact: true }).boundingBox())!;
    for (const box of boxes) expect((await box.boundingBox())!.y).toBeLessThan(save.y);
    await page.evaluate(() => {
      window.miningDashboardFixture.seats.latestFrameId = 121;
      window.miningDashboardFixture.bot.state!.currentFrameId = 121;
    });
    await overlay
      .getByRole('alert')
      .getByText(/The frame has rolled over/)
      .waitFor();
    expect(await seats.innerText()).toBe('1–2');
    expect(await add.isDisabled()).toBe(true);
    expect(await remove.isDisabled()).toBe(true);
  });

  it('limits today’s high bid and low bid sliders to live seat prices while keeping their zero origin', async () => {
    await page.evaluate(() => {
      document.querySelector('main')!.removeAttribute('inert');
      document.querySelector('[data-testid="MiningHighBidOverlay"]')!.removeAttribute('inert');
    });
    const overlay = page.getByTestId('MiningHighBidOverlay');
    const amount = overlay.getByTestId('MiningHighBid.amount').getByTestId('input-number');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: "Set today's high bid", exact: true }).click();
    const slider = overlay.getByRole('slider', { name: 'High bid per seat', exact: true });
    const endpoints = overlay.getByTestId('MiningHighBid.range');
    expect(await slider.getAttribute('aria-valuemin')).toBe('0');
    await slider.press('Home');
    await expect.poll(() => amount.innerText()).toBe('0.90');
    await slider.press('ArrowLeft');
    await expect.poll(() => amount.innerText()).toBe('0.90');
    await expect.poll(() => endpoints.innerText()).toBe('₳0\n₳1.266');

    await overlay.getByTestId('MiningLowBid.mode').click();
    await page.getByRole('option', { name: 'Custom Price', exact: true }).click();
    const lowSlider = overlay.getByRole('slider', { name: 'Low bid per seat', exact: true });
    const lowAmount = overlay.getByTestId('MiningLowBid.amount').getByTestId('input-number');
    const lowEndpoints = overlay.getByTestId('MiningLowBid.range');
    await expect.poll(() => lowAmount.innerText()).toBe('0.91');
    expect(await lowSlider.getAttribute('aria-valuenow')).toBe('910');
    await lowAmount.fill('0.5');
    expect(await lowSlider.getAttribute('aria-valuenow')).toBe('910');
    await lowAmount.blur();
    await expect.poll(() => lowAmount.innerText()).toBe('0.91');
    await lowSlider.press('End');
    await overlay.getByTestId('MiningLowBid.mode').click();
    await page.getByRole('option', { name: 'Find Lowest Possible Price', exact: true }).click();
    await overlay.getByTestId('MiningLowBid.mode').click();
    await page.getByRole('option', { name: 'Custom Price', exact: true }).click();
    await expect.poll(() => lowAmount.innerText()).toBe('1.266');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[1].microgonsPerSeat = 950_000n;
    });
    await expect.poll(() => lowAmount.innerText()).toBe('1.266');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[1].microgonsPerSeat = 900_000n;
    });
    await expect.poll(() => lowAmount.innerText()).toBe('1.266');
    const lowThumb = (await lowSlider.boundingBox())!;
    const lowTrack = (await overlay.locator('[data-slider-impl]').first().boundingBox())!;
    await page.mouse.move(lowThumb.x + lowThumb.width / 2, lowThumb.y + lowThumb.height / 2);
    await page.mouse.down();
    await page.mouse.move(lowThumb.x + lowThumb.width / 2 + 1, lowThumb.y + lowThumb.height / 2);
    await page.mouse.move(lowTrack.x, lowTrack.y + lowTrack.height / 2, { steps: 5 });
    await page.mouse.up();
    // Without an owned bid, the low price must clear the auction's 0.90 price by 0.01 ARGN.
    await expect.poll(() => lowAmount.innerText()).toBe('0.91');
    await lowSlider.press('Home');
    await lowSlider.press('ArrowLeft');
    await expect.poll(() => lowAmount.innerText()).toBe('0.91');
    expect(await lowSlider.getAttribute('aria-valuemin')).toBe('0');
    expect(await lowEndpoints.innerText()).toBe('₳0\n₳1.266');
    expect(
      await lowSlider.evaluate(element => {
        const track = element.closest('[data-slider-impl]')!.getBoundingClientRect();
        const thumb = element.getBoundingClientRect();
        return (thumb.x + thumb.width / 2 - track.x) / track.width;
      }),
    ).toBeGreaterThan(0.6);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids = [
        {
          address: '5SyntheticHigherOwnedBid',
          subAccountIndex: 0,
          bidPosition: 0,
          microgonsPerSeat: 1_050_000n,
          maxMicrogonsPerSeat: 1_200_000n,
          fundedMaxMicrogonsPerSeat: 1_200_000n,
        },
        { address: '5SyntheticLowerOwnedBid', subAccountIndex: 1, bidPosition: 1, microgonsPerSeat: 1_010_000n },
        { address: '5SyntheticLowestBid', bidPosition: 2, microgonsPerSeat: 900_000n },
      ];
    });
    // Owned bids have different prices: use our lowest (1.01), rather than our highest (1.05).
    await overlay.getByTestId('MiningLowBid.mode').click();
    await page.getByRole('option', { name: 'Find Lowest Possible Price', exact: true }).click();
    await overlay.getByTestId('MiningLowBid.mode').click();
    await page.getByRole('option', { name: 'Custom Price', exact: true }).click();
    await expect.poll(() => lowAmount.innerText()).toBe('1.01');
    expect(await lowSlider.getAttribute('aria-valuenow')).toBe('1010');
    await lowAmount.focus();
    await lowAmount.press('ControlOrMeta+A');
    await lowAmount.evaluate(element => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text', '0.5');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    expect(await lowSlider.getAttribute('aria-valuenow')).toBe('1010');
    await lowAmount.blur();
    await expect.poll(() => lowAmount.innerText()).toBe('1.01');
    await lowSlider.press('Home');
    await expect.poll(() => lowAmount.innerText()).toBe('1.01');
    await lowSlider.press('ArrowLeft');
    await expect.poll(() => lowAmount.innerText()).toBe('1.01');
    await slider.press('End');
    await expect.poll(() => amount.innerText()).toBe('1.266');
    const thumb = (await slider.boundingBox())!;
    const track = (await overlay.locator('[data-slider-impl]').last().boundingBox())!;
    await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
    await page.mouse.down();
    await page.mouse.move(track.x, track.y + track.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => amount.innerText()).toBe('1.05');
    await slider.press('Home');
    await expect.poll(() => amount.innerText()).toBe('1.05');
    expect(await endpoints.innerText()).toBe('₳0\n₳1.266');
    // The floor limits movement without compressing the zero-based visual scale.
    expect(
      await slider.evaluate(element => {
        const track = element.closest('[data-slider-impl]')!.getBoundingClientRect();
        const thumb = element.getBoundingClientRect();
        return (thumb.x + thumb.width / 2 - track.x) / track.width;
      }),
    ).toBeGreaterThan(0.75);

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids = [
        { address: '5SyntheticHigherBid', bidPosition: 0, microgonsPerSeat: 4_000_000n },
        { address: '5SyntheticLowestBid', bidPosition: 1, microgonsPerSeat: 3_200_000n },
      ];
    });
    await expect.poll(() => endpoints.innerText()).toBe('₳0\n₳3.21');
    await expect.poll(() => lowAmount.innerText()).toBe('3.21');
    await slider.press('Home');
    await expect.poll(() => amount.innerText()).toBe('3.21');
    await lowSlider.press('Home');
    await expect.poll(() => lowAmount.innerText()).toBe('3.21');
    await overlay.getByTestId('MiningLowBid.mode').click();
    await page.getByRole('option', { name: 'Find Lowest Possible Price', exact: true }).click();
    expect(await lowSlider.count()).toBe(0);
    await amount.fill('5.0005');
    await expect.poll(() => endpoints.innerText()).toBe('₳0\n₳5');
    expect(await slider.getAttribute('aria-valuemax')).toBe('5000');
    await overlay.getByRole('button', { name: 'Default', exact: true }).click();
    await expect.poll(() => amount.innerText()).toBe('0.633');
    await slider.press('Home');
    await expect.poll(() => amount.innerText()).toBe('3.20');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(() => {
      const { bot, calculator } = window.miningDashboardFixture;
      calculator.data.allowedBidIncrementMicrogons = 3_000n;
      bot.state!.winningBids = [{ address: '5SyntheticLowestBid', bidPosition: 0, microgonsPerSeat: 3_198_000n }];
    });
    await page.getByRole('button', { name: "Set today's high bid", exact: true }).click();
    await overlay.getByTestId('MiningLowBid.mode').click();
    await page.getByRole('option', { name: 'Custom Price', exact: true }).click();
    // The 3.208 floor rounds upward to 3.210 at this network's 0.003 bid increment.
    await expect.poll(() => lowAmount.innerText()).toBe('3.21');
    expect(await lowSlider.getAttribute('aria-valuenow')).toBe('1070');
    await lowSlider.press('End');
    await lowSlider.press('Home');
    await expect.poll(() => lowAmount.innerText()).toBe('3.21');
  });

  it('opens today’s high bid at the active maximum after an ARGNOT price drop and saves the displayed cap', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { Bot } = await browserImport<typeof import('../lib/Bot.ts')>('/src-vue/lib/Bot.ts');
      const { bot, config, calculator, blockWatch } = window.miningDashboardFixture;
      document.querySelector('main')!.removeAttribute('inert');
      document.querySelector('[data-testid="MiningHighBidOverlay"]')!.removeAttribute('inert');
      blockWatch.bestBlockHeader.frameId = 120;
      bot.saveAuctionBids = Bot.prototype.saveAuctionBids.bind(bot);
      bot.loadServerConfig = async () => undefined;
      config.saveBiddingRules = async () => undefined;
      calculator.data.micronotsToMineThisSeat = 1_000_000n;
      calculator.data.microgonExchangeRateTo.ARGNOT = 100_000n;
      // The standing cap was submitted before the ARGNOT price fell.
      bot.state!.submittedBidRange = { minimum: 500_000n, maximum: 1_966_000n };
      bot.state!.winningBids = [
        {
          address: 'synthetic-standing-bid',
          subAccountIndex: 0,
          microgonsPerSeat: 500_000n,
          maxMicrogonsPerSeat: 1_966_000n,
          fundedMaxMicrogonsPerSeat: 1_966_000n,
        },
      ];
    });
    const { activities, publish } = await connectMiningServer();
    const open = page.getByRole('button', { name: "Set today's high bid", exact: true });
    const overlay = page.getByTestId('MiningHighBidOverlay');
    const amount = overlay.getByTestId('MiningHighBid.amount').getByTestId('input-number');
    const range = page.getByTestId('MiningDashboard.submittedBid');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await open.click();
    await expect.poll(() => range.innerText()).toBe('₳0.50 TO ₳1.97');
    await expect.poll(() => amount.innerText()).toBe('1.966');
    expect(
      await overlay.getByRole('slider', { name: 'High bid per seat', exact: true }).getAttribute('aria-valuetext'),
    ).toBe('1.966 ARGN');
    await overlay.getByRole('button', { name: 'Save Bids', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.highBidOverride)).toEqual({
      frameId: 120,
      microgonsPerSeat: 1_966_000n,
    });

    await open.click();
    await overlay.getByRole('button', { name: 'Default', exact: true }).click();
    // 1.10 ARGN + 1 ARGNOT at 0.10 ARGN, divided by 1.5, less 0.10 fees.
    await expect.poll(() => amount.innerText()).toBe('0.70');
    await overlay.getByRole('button', { name: 'Save Bids', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.highBidOverride)).toEqual({
      frameId: 120,
      microgonsPerSeat: 700_000n,
    });
    expect(await page.evaluate(() => window.miningDashboardFixture.bot.miningActivities?.bid)).toMatchObject({
      kind: 'decreasing-high-bid',
      target: 700_000n,
      status: 'pending',
    });
    expect(await range.innerText()).toBe('₳0.50 TO ₳1.97');

    const activity = (await activities.snapshot()).bid!;
    const transaction: import('@argonprotocol/apps-core').IMiningBidTransaction = {
      hash: `0x${'01'.repeat(32)}`,
      kind: 'maximum',
      status: 'pending',
      submissionStatus: 'preparing',
      preparedAtBlock: 100,
      expiresAtBlock: 108,
      checkedThroughBlock: 99,
      observedAtBlock: 100,
      confirmations: 0,
    };
    await activities.prepareBidTransaction({
      transaction,
      frameId: 120,
      minimumBid: activity.minimumBid,
      maximumBid: activity.maximumBid!,
    });
    await activities.observeBidBroadcast({ hash: transaction.hash, status: 'submitted', submittedAtBlock: 100 });
    await publish();
    // Closing the editor restores trigger focus, which can open the tooltip before hover.
    await page.mouse.click(0, 0);
    await page.clock.runFor(500);
    expect(await open.getByTestId('MiningDashboard.bidChainStatus').count()).toBe(0);
    await expect.poll(() => page.getByTestId('MiningDashboard.bidChainStatus').count()).toBe(0);
    await open.hover();
    await page.clock.runFor(500);
    const chainStatus = page.getByRole('tooltip').getByTestId('MiningDashboard.bidChainStatus');
    await expect.poll(() => chainStatus.innerText()).toBe('Submitted at block #100 · waiting for inclusion');
    expect(await chainStatus.isVisible()).toBe(true);
    await activities.observeBidTransaction(activity.revision, {
      ...transaction,
      status: 'in-block',
      inclusion: { blockNumber: 101, blockHash: `0x${'02'.repeat(32)}` },
      confirmations: 2,
      observedAtBlock: 102,
    });
    await publish();
    await expect.poll(() => chainStatus.innerText()).toBe('Included in block #101 · 2 confirmations');
    expect(await range.innerText()).toBe('₳0.50 TO ₳1.97');
    await activities.observeBidTransaction(activity.revision, {
      ...transaction,
      status: 'finalized',
      inclusion: { blockNumber: 101, blockHash: `0x${'02'.repeat(32)}` },
      confirmations: 3,
      observedAtBlock: 103,
    });
    await publish();
    await expect.poll(() => chainStatus.innerText()).toBe('Finalized in block #101 · verifying bid change');
    expect(await open.innerText()).not.toContain('Finalized in block');
    expect((await open.boundingBox())!.height).toBe(72);
    await page.mouse.move(0, 0);
    await page.clock.runFor(500);
    await expect.poll(() => page.getByTestId('MiningDashboard.bidChainStatus').count()).toBe(0);

    // An unknown pending commitment can withhold the full range while a standing maximum remains known.
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.submittedBidRange = undefined;
      state.winningBids[0].fundedMaxMicrogonsPerSeat = 600_000n;
    });
    await expect.poll(() => range.innerText()).toBe('₳0.50 TO ₳0.60');
    // Reopening uses the standing maximum, independently of funding coverage and the pending lower request.
    await open.click();
    await expect.poll(() => amount.innerText()).toBe('1.966');
    await amount.fill('1.4');
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.submittedBidRange = { minimum: 500_000n, maximum: 700_000n };
      state.winningBids[0].maxMicrogonsPerSeat = 700_000n;
      state.winningBids[0].fundedMaxMicrogonsPerSeat = 700_000n;
    });
    await expect.poll(() => range.innerText()).toBe('₳0.50 TO ₳0.70');
    expect(await amount.innerText()).toBe('1.4');
    await overlay.getByRole('button', { name: 'Save Bids', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.highBidOverride)).toEqual({
      frameId: 120,
      microgonsPerSeat: 1_400_000n,
    });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct)).toBe(
      50,
    );
  });

  it('shows later seat submissions and reveals separately from the maximum update on the mounted dashboard', async () => {
    const { activities, publish } = await connectMiningServer();
    const saved = await activities.snapshot();
    await activities.acceptRules({
      rules: { ...saved.biddingRules!, highBidOverride: { frameId: 120, microgonsPerSeat: 3_000_000n } },
      frameId: 120,
      minimumBid: 0n,
      maximumBid: 3_000_000n,
      previousMinimum: 0n,
      previousMaximum: 2_000_000n,
      policyPending: false,
    });
    const transaction: import('@argonprotocol/apps-core').IMiningBidTransaction = {
      hash: `0x${'31'.repeat(32)}`,
      kind: 'maximum',
      preparedAtBlock: 100,
      submittedAtBlock: 100,
      expiresAtBlock: 108,
      submissionStatus: 'submitted',
      status: 'pending',
      observedAtBlock: 100,
      checkedThroughBlock: 99,
      confirmations: 0,
    };
    await activities.prepareBidTransaction({ transaction, frameId: 120, minimumBid: 0n, maximumBid: 3_000_000n });
    await publish();
    const status = page.getByTestId('MiningDashboard.bidStatus');
    const range = page.getByTestId('MiningDashboard.submittedBid');
    const previousRange = await range.innerText();
    await expect.poll(() => status.innerText()).toBe('Increasing High Bid By ₳1.00');

    const revision = (await activities.snapshot()).bid!.revision;
    await activities.observeBidTransaction(revision, {
      ...transaction,
      status: 'finalized',
      inclusion: { blockNumber: 101, blockHash: `0x${'32'.repeat(32)}` },
      observedAtBlock: 103,
      confirmations: 3,
    });
    for (const [index, kind] of (['bid', 'reveal'] as const).entries()) {
      await activities.prepareBidTransaction({
        transaction: {
          ...transaction,
          hash: `0x${String(40 + index).repeat(32)}`,
          kind,
          preparedAtBlock: 103 + index,
          submittedAtBlock: 103 + index,
          expiresAtBlock: 111 + index,
        },
        frameId: 120,
        minimumBid: 0n,
        maximumBid: 3_000_000n,
      });
      await publish();
      await expect.poll(() => status.innerText()).toBe('Submitting Bids');
      expect(await range.innerText()).toBe(previousRange);
      expect((await activities.snapshot()).bid!.transactions).toHaveLength(index + 2);
    }
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.isBidInProgress = false;
      state.submittedBidRange = { minimum: 1_000_000n, maximum: 3_000_000n };
      state.winningBids = [
        {
          address: 'synthetic-settled-miner',
          subAccountIndex: 0,
          microgonsPerSeat: 1_000_000n,
          maxMicrogonsPerSeat: 3_000_000n,
          fundedMaxMicrogonsPerSeat: 3_000_000n,
        },
      ];
    });
    await publish(true);
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    expect(await range.innerText()).toBe('₳1.00 TO ₳3.00');
  });

  it('edits today’s high bid independently, retries without losing the draft, and expires an open editor at rollover', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { Bot } = await browserImport<typeof import('../lib/Bot.ts')>('/src-vue/lib/Bot.ts');
      const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const fixture = window.miningDashboardFixture;
      const { bot, config, blockWatch } = fixture;
      document.querySelector('main')!.removeAttribute('inert');
      document.querySelector('[data-testid="MiningHighBidOverlay"]')!.removeAttribute('inert');
      Object.defineProperty(bot, 'config', { value: config, configurable: true });
      blockWatch.bestBlockHeader.frameId = 120;
      bot.saveAuctionBids = Bot.prototype.saveAuctionBids.bind(bot);
      bot.loadServerConfig = async () => undefined;
      config.saveBiddingRules = async () => undefined;
      fixture.originalRules = JsonExt.stringify(config.biddingRules);
    });
    const serverActivity = await connectMiningServer({ rejectFirst: true });
    const open = page.getByRole('button', { name: "Set today's high bid", exact: true });
    const overlay = page.getByTestId('MiningHighBidOverlay');
    const amount = overlay.getByTestId('MiningHighBid.amount').getByTestId('input-number');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await open.click();
    await expect.poll(() => overlay.innerText()).toContain('High Bid');
    // 1.10 ARGN rewards / 1.5 minimum return, less 0.10 fees, rounded to 0.001 increments.
    await expect.poll(() => amount.innerText()).toBe('0.633');
    expect(await page.locator('.BotEditOverlay').count()).toBe(0);
    const slider = overlay.getByRole('slider', { name: 'High bid per seat', exact: true });
    const lowSlider = overlay.getByRole('slider', { name: 'Low bid per seat', exact: true });
    const lowMode = overlay.getByTestId('MiningLowBid.mode');
    const lowAmount = overlay.getByTestId('MiningLowBid.amount').getByTestId('input-number');
    await expect.poll(() => lowMode.innerText()).toBe('Find Lowest Possible Price');
    expect(await lowAmount.count()).toBe(0);
    expect(await lowSlider.count()).toBe(0);
    await lowMode.click();
    await page.getByRole('option', { name: 'Custom Price', exact: true }).click();
    const thumb = (await lowSlider.boundingBox())!;
    const track = (await overlay.locator('[data-slider-impl]').first().boundingBox())!;
    await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
    await page.mouse.down();
    // Reka measures the grab offset on the first move, so start with a small movement.
    await page.mouse.move(thumb.x + thumb.width / 2 + 1, thumb.y + thumb.height / 2);
    await page.mouse.move(track.x + track.width, track.y + track.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => lowMode.innerText()).toBe('Custom Price');
    await expect.poll(() => lowAmount.innerText()).toBe('1.266');
    await expect.poll(() => amount.innerText()).toBe('1.266');
    expect(await lowSlider.getAttribute('aria-valuemax')).toBe(await slider.getAttribute('aria-valuemax'));
    await slider.press('Home');
    await expect.poll(() => amount.innerText()).toBe('1.266');
    await overlay.getByRole('button', { name: 'Default', exact: true }).click();
    await expect.poll(() => amount.innerText()).toBe('1.266');
    await amount.fill('0.5');
    await amount.blur();
    await expect.poll(() => amount.innerText()).toBe('1.266');
    await lowAmount.fill('1.3005');
    await expect.poll(() => lowSlider.getAttribute('aria-valuetext')).toBe('1.301 ARGN');
    await expect.poll(() => amount.innerText()).toBe('1.301');
    await lowMode.click();
    await page.getByRole('option', { name: 'Find Lowest Possible Price', exact: true }).click();
    expect(await lowSlider.count()).toBe(0);
    expect(await lowAmount.count()).toBe(0);
    await overlay.getByRole('button', { name: 'Default', exact: true }).click();
    await expect.poll(() => amount.innerText()).toBe('0.633');
    await slider.focus();
    await slider.press('ArrowRight');
    await expect.poll(() => amount.innerText()).toBe('0.90');
    await slider.press('End');
    await expect.poll(() => amount.innerText()).toBe('1.301');
    await amount.fill('5');
    await expect.poll(() => slider.getAttribute('aria-valuetext')).toBe('5 ARGN');
    await expect.poll(() => slider.getAttribute('aria-valuemax')).toBe('5000');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(
      await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.highBidOverride),
    ).toBeUndefined();
    await open.click();
    await expect.poll(() => amount.innerText()).toBe('0.633');
    await expect.poll(() => lowMode.innerText()).toBe('Find Lowest Possible Price');
    await amount.fill('5');
    await lowMode.click();
    await page.getByRole('option', { name: 'Custom Price', exact: true }).click();
    await lowAmount.fill('1.2');
    const originalBids = await page.evaluate(() => window.miningDashboardFixture.bot.state!.winningBids);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids = [
        {
          address: 'synthetic-low-bid-one',
          subAccountIndex: 0,
          microgonsPerSeat: 1_000_000n,
          maxMicrogonsPerSeat: 2_000_000n,
          fundedMaxMicrogonsPerSeat: 2_000_000n,
        },
        {
          address: 'synthetic-low-bid-two',
          subAccountIndex: 1,
          microgonsPerSeat: 1_100_000n,
          maxMicrogonsPerSeat: 2_000_000n,
          fundedMaxMicrogonsPerSeat: 2_000_000n,
        },
      ];
    });
    await overlay.getByRole('button', { name: 'Save Bids', exact: true }).click();
    await overlay
      .getByRole('alert')
      .getByText('Synthetic upload unavailable. Please try again.', { exact: true })
      .waitFor();
    expect(await amount.innerText()).toBe('5.00');
    expect(await lowAmount.innerText()).toBe('1.20');
    expect(await page.getByTestId('MiningDashboard').isVisible()).toBe(true);
    await overlay.getByRole('button', { name: 'Save Bids', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.highBidOverride)).toEqual({
      frameId: 120,
      microgonsPerSeat: 5_000_000n,
    });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.lowBidOverride)).toEqual({
      frameId: 120,
      microgonsPerSeat: 1_200_000n,
    });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct)).toBe(
      50,
    );
    const bidStatus = page.getByTestId('MiningDashboard.bidStatus');
    const submittedBid = page.getByTestId('MiningDashboard.submittedBid');
    const capital = page.getByRole('button', { name: 'Available Capital', exact: true });
    const capitalValue = await page.getByTestId('MiningDashboard.botCapital').innerText();
    await expect.poll(() => bidStatus.innerText()).toBe('Increasing Low Bid By ₳0.20');
    expect(await submittedBid.innerText()).toBe('₳1.00 TO ₳2.00');
    expect((await open.boundingBox())!.height).toBe(72);
    expect((await capital.boundingBox())!.height).toBe(68);
    await page.evaluate(() => {
      const { bot } = window.miningDashboardFixture;
      bot.updateState({
        ...bot.state!,
        maximumBidMicrogonsPerSeat: 5_000_000n,
        botLastActiveBlockNumber: bot.state!.botLastActiveBlockNumber + 1,
        auctionSnapshot: { ...bot.state!.auctionSnapshot!, minimumBid: 1_200_000n },
      });
      bot.state!.winningBids[0].microgonsPerSeat = 1_200_000n;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.10 TO ₳2.00');
    expect(await bidStatus.innerText()).toBe('Increasing Low Bid By ₳0.20');
    await open.click();
    await expect.poll(() => amount.innerText()).toBe('2.00');
    await amount.fill('5');
    await overlay.getByRole('button', { name: 'Save Bids', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    await expect.poll(() => bidStatus.innerText()).toBe('Increasing Low Bid By ₳0.20');
    await page.evaluate(() => {
      for (const bid of window.miningDashboardFixture.bot.state!.winningBids) {
        bid.microgonsPerSeat = 1_200_000n;
        bid.maxMicrogonsPerSeat = 5_000_000n;
      }
    });
    await serverActivity.publish(true);
    await expect.poll(() => bidStatus.innerText()).toBe('Your Current Bid Range');
    expect(await submittedBid.innerText()).toBe('₳1.20 TO ₳2.00');
    expect(await page.getByTestId('MiningDashboard.botCapital').innerText()).toBe(capitalValue);
    expect((await open.boundingBox())!.height).toBe(72);
    expect((await capital.boundingBox())!.height).toBe(68);
    await open.hover();
    await page.clock.runFor(500);
    await expect
      .poll(() => page.getByRole('tooltip').getByTestId('MiningDashboard.bidChainStatus').innerText())
      .toMatch(/^Applied at block #/);
    expect(await open.getByTestId('MiningDashboard.bidChainStatus').count()).toBe(0);
    expect(await page.getByRole('tooltip').innerText()).not.toContain('Waiting for complete current bid data');
    await page.mouse.move(0, 0);
    await page.clock.runFor(500);
    await page.evaluate(bids => {
      window.miningDashboardFixture.bot.state!.winningBids = bids;
    }, originalBids);
    await open.click();
    await expect.poll(() => amount.innerText()).toBe('5.00');
    await expect.poll(() => lowMode.innerText()).toBe('Custom Price');
    await expect.poll(() => lowAmount.innerText()).toBe('1.20');
    await overlay.getByRole('button', { name: 'Default', exact: true }).click();
    await expect.poll(() => amount.innerText()).toBe('1.20');
    await overlay.getByRole('button', { name: 'Save Bids', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.highBidOverride)).toEqual({
      frameId: 120,
      microgonsPerSeat: 1_200_000n,
    });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.lowBidOverride)).toEqual({
      frameId: 120,
      microgonsPerSeat: 1_200_000n,
    });
    await open.click();
    await expect.poll(() => amount.innerText()).toBe('1.20');
    await lowMode.click();
    await page.getByRole('option', { name: 'Find Lowest Possible Price', exact: true }).click();
    await overlay.getByRole('button', { name: 'Default', exact: true }).click();
    await expect.poll(() => amount.innerText()).toBe('0.633');
    await overlay.getByRole('button', { name: 'Save Bids', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(JsonExt.parse<IBiddingRules>(await page.evaluate(() => window.miningDashboardFixture.savedRules!))).toEqual({
      ...JsonExt.parse<IBiddingRules>(await page.evaluate(() => window.miningDashboardFixture.originalRules!)),
      highBidOverride: { frameId: 120, microgonsPerSeat: 633_000n },
    });
    // Default saves the displayed price for this frame, independently of the bot's cached automatic ceiling.
    expect(await page.evaluate(() => window.miningDashboardFixture.bot.miningActivities?.bid?.maximumBid)).toBe(
      633_000n,
    );
    await page.evaluate(() => {
      const { bot } = window.miningDashboardFixture;
      bot.updateState({
        ...bot.state!,
        maximumBidMicrogonsPerSeat: 633_000n,
        botLastActiveBlockNumber: bot.state!.botLastActiveBlockNumber + 1,
        auctionSnapshot: { ...bot.state!.auctionSnapshot!, minimumBid: 0n },
        nextBid: undefined,
      });
    });
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids = [
        {
          address: 'synthetic-final-bid',
          subAccountIndex: 0,
          microgonsPerSeat: 500_000n,
          maxMicrogonsPerSeat: 633_000n,
          fundedMaxMicrogonsPerSeat: 633_000n,
        },
      ];
    });
    await serverActivity.publish(true);
    await expect.poll(() => page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
    await open.click();
    await amount.fill('7');
    await page.evaluate(() => {
      const { seats, bot } = window.miningDashboardFixture;
      seats.latestFrameId = 121;
      bot.state!.currentFrameId = 121;
    });
    await overlay
      .getByRole('alert')
      .getByText(/The frame has rolled over/)
      .waitFor();
    expect(await overlay.getByRole('button', { name: 'Save Bids', exact: true }).isDisabled()).toBe(true);
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.highBidOverride)).toEqual({
      frameId: 120,
      microgonsPerSeat: 633_000n,
    });
  });

  it('edits local goals independently without showing a seat-count banner', async () => {
    // The fixed Storybook frame intentionally blocks dashboard commands.
    const openGoals = () =>
      page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
          '/src-vue/emitters/basicEmitter.ts',
        );
        emitter.emit('openMiningGoalsOverlay');
      });
    const previousBid = await page.evaluate(() => {
      const { config, seats } = window.miningDashboardFixture;
      Object.assign(config, { miningGoals: { type: 'Min', period: 'Total', count: 5, percent: 0 } });
      seats.activeSeats.seatCount = 2;
      return config.biddingRules.minimumTenDayReturnPct.toString();
    });
    expect(await page.getByTestId('MiningGoalAlert').count()).toBe(0);
    await openGoals();
    const overlay = page.getByTestId('MiningGoalsOverlay');
    expect(await overlay.getByRole('combobox', { name: 'Goal period', exact: true }).innerText()).toBe('Total');
    await overlay.getByRole('combobox', { name: 'Goal period', exact: true }).click();
    expect(await page.getByRole('option').allTextContents()).toEqual(['Per Day', 'Total']);
    await page.getByRole('option', { name: 'Per Day', exact: true }).click();
    await overlay.getByTestId('input-number').fill('8');
    expect(await page.evaluate(() => window.miningDashboardFixture.config.miningGoals.count)).toBe(5);
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(await page.evaluate(() => window.miningDashboardFixture.config.miningGoals.count)).toBe(5);
    expect(await page.evaluate(() => window.miningDashboardFixture.config.miningGoals.period)).toBe('Total');
    await openGoals();
    expect(await overlay.getByRole('combobox', { name: 'Goal period', exact: true }).innerText()).toBe('Total');
    await overlay.getByRole('combobox', { name: 'Goal period', exact: true }).click();
    await page.getByRole('option', { name: 'Per Day', exact: true }).click();
    await overlay.getByTestId('input-number').fill('2.5');
    await page.evaluate(() => {
      const config = window.miningDashboardFixture.config;
      const save = config.saveMiningGoals;
      let fail = true;
      config.saveMiningGoals = async goals => {
        if (fail) {
          fail = false;
          throw new Error('Synthetic settings storage failure');
        }
        await save(goals);
      };
    });
    await overlay.getByRole('button', { name: 'Save Changes', exact: true }).click();
    await overlay.getByRole('alert').waitFor();
    expect(await page.evaluate(() => window.miningDashboardFixture.config.miningGoals.count)).toBe(5);
    expect(await page.evaluate(() => window.miningDashboardFixture.config.miningGoals.period)).toBe('Total');
    await overlay.getByRole('button', { name: 'Save Changes', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.miningDashboardFixture.config.miningGoals.count)).toBe(3);
    expect(await page.evaluate(() => window.miningDashboardFixture.config.miningGoals.period)).toBe('Day');
    await openGoals();
    expect(await overlay.getByRole('combobox', { name: 'Goal period', exact: true }).innerText()).toBe('Per Day');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(
      await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct.toString()),
    ).toBe(previousBid);
    await page.evaluate(() => {
      const { config } = window.miningDashboardFixture;
      Object.assign(config, { miningGoals: { type: 'MinPercent', period: 'Total', count: 0, percent: 1 } });
    });
    expect(await page.getByTestId('MiningGoalAlert').count()).toBe(0);
    await openGoals();
    expect(await overlay.getByTestId('input-number').innerText()).toBe('1');
    await overlay.getByRole('combobox', { name: 'Goal quantity type', exact: true }).click();
    expect(await page.getByRole('option').allTextContents()).toEqual(['Min', 'Min Percent']);
    await page.getByRole('option', { name: 'Min Percent', exact: true }).click();
    expect(await overlay.innerText()).not.toMatch(/Profit Usage|Per Frame|Per Epoch|Max Percent/);
  });

  it('shows an amber out-of-range bid only with zero winners and clears it at the winning cutoff', async () => {
    await page.evaluate(() => {
      const { bot, config } = window.miningDashboardFixture;
      Object.assign(config, { miningGoals: { type: 'Min', period: 'Total', count: 0, percent: 0 } });
      Object.assign(bot.state!, {
        currentAuctionSeatCount: 3,
        submittedBidRange: null,
        maximumBidMicrogonsPerSeat: 500_000n,
        maxSeatsReductionReason: undefined,
        winningBids: [2_000_000n, 900_000n, 500_000n].map((amount, index) => ({
          address: `synthetic-rival-${index}`,
          microgonsPerSeat: amount,
          maxMicrogonsPerSeat: amount,
          fundedMaxMicrogonsPerSeat: amount,
        })),
      });
      Object.assign(bot.state!.auctionSnapshot!, {
        minimumBid: 0n,
        seatCount: 3,
        seatGoal: 3,
        bidIncrement: 1_000n,
        paidBids: [],
        fundedMicrogons: 0n,
        rivalMaximums: [2_000_000n, 900_000n, 500_000n],
      });
    });
    const status = page.getByTestId('MiningDashboard.bidStatus');
    const bid = page.getByRole('button', { name: "Set today's high bid", exact: true });
    await expect.poll(() => status.innerText()).toBe('Out of Range Bid');
    expect(await status.getAttribute('class')).toContain('text-amber-700');
    expect(await status.getAttribute('class')).not.toContain('text-red-700');
    expect(await bid.getAttribute('class')).toContain('bg-amber-50');
    expect(await bid.getAttribute('class')).not.toContain('bg-red-50');
    expect(await page.getByTestId('MiningDashboard.submittedBid').innerText()).toBe('₳0.00 TO ₳0.50');

    await page.evaluate(() => {
      const { bot, wallets } = window.miningDashboardFixture;
      wallets.isLoaded = true;
      wallets.miningBotWallet.availableMicrogons = 0n;
      bot.state!.maxSeatsReductionReason = 'insufficient-argon-balance';
    });
    // The funding blocker and uncompetitive range each remain visible.
    await expect.poll(() => page.getByTestId('MiningDashboard.capitalStatus').innerText()).toBe('More ARGN Needed');
    await expect.poll(() => status.innerText()).toBe('Out of Range Bid');
    expect(await bid.locator('[class*="animate-spin"]').count()).toBe(0);
    await page.evaluate(() => {
      const { bot, wallets } = window.miningDashboardFixture;
      wallets.miningBotWallet.availableMicrogons = 10_000_000n;
      bot.state!.maxSeatsReductionReason = undefined;
    });
    await expect.poll(() => status.innerText()).toBe('Out of Range Bid');

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 501_000n;
    });
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.maximumBidMicrogonsPerSeat = 500_000n;
      state.isBidInProgress = true;
    });
    await expect.poll(() => status.innerText()).toBe('Submitting Bids');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.isBidInProgress = false;
    });
    await expect.poll(() => status.innerText()).toBe('Out of Range Bid');
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids[2] = {
        address: 'synthetic-owned-miner',
        subAccountIndex: 0,
        microgonsPerSeat: 500_000n,
        fundedMaxMicrogonsPerSeat: 500_000n,
      };
    });
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids.pop();
      state.auctionSnapshot!.rivalMaximums.pop();
    });
    // An auction with a vacant seat can accept a bid below its rivals' maxima.
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');

    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.maximumBidMicrogonsPerSeat = 300_000n;
      state.winningBids = [100_000n, 100_000n, 100_000n].map((amount, index) => ({
        address: `synthetic-shared-wallet-rival-${index}`,
        microgonsPerSeat: amount,
        maxMicrogonsPerSeat: 500_000n,
        fundedMaxMicrogonsPerSeat: 500_000n,
      }));
      Object.assign(state.auctionSnapshot!, {
        bidIncrement: 10_000n,
        rivalMaximums: [500_000n, 350_000n, 230_000n],
      });
    });
    // Shared-wallet quantity limits allow a seat even though every individual rival maximum is higher.
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 230_000n;
    });
    await expect.poll(() => status.innerText()).toBe('Out of Range Bid');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 240_000n;
    });
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
  });

  it('shows independent funding and range warnings while preserving a real transaction in progress', async () => {
    const { activities, publish } = await connectMiningServer();
    const rules = (await activities.snapshot()).biddingRules!;
    await activities.acceptRules({
      rules: { ...rules, highBidOverride: { frameId: 120, microgonsPerSeat: 600_000n } },
      frameId: 120,
      minimumBid: 0n,
      maximumBid: 600_000n,
      previousMaximum: 500_000n,
      policyPending: false,
    });
    await page.evaluate(() => {
      document.querySelector('main')!.removeAttribute('inert');
      const { bot, config, wallets } = window.miningDashboardFixture;
      Object.assign(config, { miningGoals: { type: 'Min', period: 'Total', count: 0, percent: 0 } });
      Object.assign(bot.state!, {
        currentAuctionSeatCount: 3,
        maximumBidMicrogonsPerSeat: 600_000n,
        submittedBidRange: null,
        isBidInProgress: true,
        maxSeatsReductionReason: 'insufficient-argon-balance',
        winningBids: [2_000_000n, 900_000n, 700_000n].map((amount, index) => ({
          address: `synthetic-rival-${index}`,
          microgonsPerSeat: amount,
          fundedMaxMicrogonsPerSeat: amount,
        })),
      });
      Object.assign(bot.state!.auctionSnapshot!, {
        seatCount: 3,
        seatGoal: 3,
        bidIncrement: 1_000n,
        availableMinerCount: 3,
        paidBids: [],
        fundedMicrogons: 0n,
        rivalMaximums: [2_000_000n, 900_000n, 700_000n],
      });
      wallets.isLoaded = true;
      wallets.miningBotWallet.availableMicrogons = 0n;
    });
    await publish();
    const status = page.getByTestId('MiningDashboard.bidStatus');
    const capital = page.getByTestId('MiningDashboard.capitalStatus');
    const bid = page.getByRole('button', { name: "Set today's high bid", exact: true });
    await expect.poll(() => status.innerText()).toBe('Out of Range Bid');
    expect(await capital.innerText()).toBe('More ARGN Needed');
    expect(await status.getAttribute('class')).toContain('text-amber-700');
    expect(await bid.getAttribute('class')).toContain('bg-amber-50');
    expect(await bid.locator('[class*="animate-spin"]').count()).toBe(0);
    expect(await page.getByTestId('MiningDashboard.submittedBid').innerText()).toBe('₳0.00 TO ₳0.60');
    expect((await activities.snapshot()).bid?.status).toBe('pending');
    await bid.hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('Your high bid is below the current market price.');
    await page.mouse.move(0, 0);

    await page.evaluate(() => {
      const { bot, wallets } = window.miningDashboardFixture;
      wallets.miningBotWallet.availableMicrogons = 10_000_000n;
      bot.state!.maxSeatsReductionReason = 'max-bid-too-low';
    });
    await expect.poll(() => status.innerText()).toBe('Out of Range Bid');
    await expect.poll(() => capital.innerText()).toBe('Available Capital');
    expect(await bid.locator('[class*="animate-spin"]').count()).toBe(0);
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids[2].microgonsPerSeat = 500_000n;
      state.winningBids[2].fundedMaxMicrogonsPerSeat = 500_000n;
      state.auctionSnapshot!.rivalMaximums[2] = 500_000n;
      state.maxSeatsReductionReason = undefined;
    });
    await expect.poll(() => status.innerText()).toBe('Increasing High Bid By ₳0.10');
    const hash = '0x' + '56'.repeat(32);
    await activities.prepareBidTransaction({
      frameId: 120,
      minimumBid: 0n,
      maximumBid: 600_000n,
      transaction: {
        hash,
        kind: 'bid',
        preparedAtBlock: 24_004,
        expiresAtBlock: 24_068,
        submissionStatus: 'preparing',
        status: 'pending',
        observedAtBlock: 24_004,
        checkedThroughBlock: 24_003,
        confirmations: 0,
      },
    });
    await publish();
    await page.evaluate(() => {
      const { bot, wallets } = window.miningDashboardFixture;
      wallets.miningBotWallet.availableMicrogons = 0n;
      bot.state!.maxSeatsReductionReason = 'insufficient-argon-balance';
      bot.state!.winningBids[2].microgonsPerSeat = 700_000n;
      bot.state!.winningBids[2].fundedMaxMicrogonsPerSeat = 700_000n;
      bot.state!.auctionSnapshot!.rivalMaximums[2] = 700_000n;
    });
    await expect.poll(() => status.innerText()).toBe('Submitting Bids');
    expect(await bid.locator('[class*="animate-spin"]').count()).toBe(1);
    await activities.observeBidBroadcast({ hash, status: 'failed', error: 'Synthetic submission rejected' });
    await publish();
    await expect.poll(() => status.innerText()).toBe('Out of Range Bid');
    expect(await capital.innerText()).toBe('More ARGN Needed');
    expect(await bid.locator('[class*="animate-spin"]').count()).toBe(0);
    expect((await activities.snapshot()).bid?.status).toBe('pending');
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids[2].microgonsPerSeat = 500_000n;
      state.winningBids[2].fundedMaxMicrogonsPerSeat = 500_000n;
      state.auctionSnapshot!.rivalMaximums[2] = 500_000n;
    });
    // A competitive range stays neutral while funding still prevents another submission.
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    expect(await capital.innerText()).toBe('More ARGN Needed');
    expect(await bid.locator('[class*="animate-spin"]').count()).toBe(0);
  });

  it('warns for today’s high bid overlay estimated seat count without a bot blocker and clears each funded asset', async () => {
    await page.evaluate(() => {
      const { bot, config, wallets, calculator, seats } = window.miningDashboardFixture;
      Object.assign(config, { miningGoals: { type: 'Min', period: 'Total', count: 0, percent: 0 } });
      config.biddingRules.highBidOverride = { frameId: bot.state!.currentFrameId, microgonsPerSeat: 901_000n };
      bot.loadServerConfig = async () => undefined;
      document.querySelector('main')!.removeAttribute('inert');
      document.querySelector('[data-testid="MiningHighBidOverlay"]')!.removeAttribute('inert');
      Object.assign(bot.state!, {
        // The included range still owns the overlay estimate while a lower policy maximum is configured.
        maximumBidMicrogonsPerSeat: 600_000n,
        currentAuctionSeatCount: 3,
        submittedBidRange: { minimum: 0n, maximum: 901_000n },
        maxSeatsReductionReason: undefined,
        winningBids: [2_000_000n, 900_000n, 500_000n].map((amount, index) => ({
          address: `synthetic-rival-${index}`,
          microgonsPerSeat: amount,
          fundedMaxMicrogonsPerSeat: amount,
        })),
        auctionSnapshot: {
          frameId: bot.state!.currentFrameId,
          blockNumber: bot.state!.botLastActiveBlockNumber,
          seatCount: 3,
          seatGoal: 3,
          bidIncrement: 1_000n,
          minimumBid: 0n,
          micronotsPerSeat: 10_000n,
          availableMinerCount: 3,
          paidBids: [],
          fundedMicrogons: 0n,
          protectedMicrogons: 10_000n,
          rivalMaximums: [2_000_000n, 900_000n, 500_000n],
          isBiddingOpen: true,
        },
      });
      wallets.isLoaded = true;
      seats.allWinningBids = [];
      wallets.miningBotWallet.availableMicrogons = 2_011_999n;
      wallets.miningBotWallet.availableMicronots = 19_999n;
      wallets.miningBotWallet.reservedMicrogons = 0n;
      wallets.miningBotWallet.reservedMicronots = 0n;
      calculator.data.estimatedTransactionFee = 100_000n;
    });
    const status = page.getByTestId('MiningDashboard.capitalStatus');
    await expect.poll(() => status.innerText()).toBe('More ARGN Needed');
    const overlay = page.getByTestId('MiningHighBidOverlay');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: "Set today's high bid", exact: true }).click();
    await expect.poll(() => overlay.getByTestId('MiningHighBid.seats').innerText()).toBe('1–2');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Available Capital', exact: true }).click();
    const capitalOverlay = page.getByTestId('MiningCapitalOverlay');
    const capitalNotice = capitalOverlay.getByTestId('MiningCapitalForm.capitalNotice');
    await expect
      .poll(() => capitalNotice.innerText())
      .toContain("There's only enough ARGN to fund 1 of 2 seats. Add more below.");
    expect(await capitalOverlay.getByRole('button', { name: 'Fix', exact: true }).count()).toBe(0);
    expect(await capitalOverlay.getByTestId('MiningCapitalForm.argonShortfall').count()).toBe(0);
    const argonAmount = capitalOverlay.getByTestId('MiningCapitalOverlay.argonTarget').getByTestId('input-number');
    const argonotAmount = capitalOverlay.getByTestId('MiningCapitalOverlay.argonotTarget').getByTestId('input-number');
    await argonotAmount.fill('0.019999');
    await argonotAmount.press('Tab');
    await argonAmount.fill('2.012');
    await argonAmount.press('Tab');
    await expect
      .poll(() => capitalNotice.innerText())
      .toContain("There's only enough ARGNOT to fund 1 of 2 seats. Add more below.");
    expect(await capitalOverlay.getByRole('button', { name: 'Fix', exact: true }).count()).toBe(0);
    await argonotAmount.fill('0.02');
    await argonotAmount.press('Tab');
    await expect.poll(() => capitalNotice.count()).toBe(0);
    await capitalOverlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicrogons = 2_012_000n;
    });
    await page.getByRole('button', { name: 'Available Capital', exact: true }).click();
    await expect.poll(() => status.innerText()).toBe('More ARGNOT Needed');
    await expect
      .poll(() => capitalNotice.innerText())
      .toContain("There's only enough ARGNOT to fund 1 of 2 seats. Add more below.");
    expect(await capitalOverlay.getByTestId('MiningCapitalForm.argonotShortfall').count()).toBe(0);
    await capitalOverlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicronots = 20_000n;
    });
    await page.getByRole('button', { name: 'Available Capital', exact: true }).click();
    await expect.poll(() => status.innerText()).toBe('Available Capital');
    expect(await capitalNotice.count()).toBe(0);
    await capitalOverlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(() => {
      const { wallets } = window.miningDashboardFixture;
      wallets.miningBotWallet.availableMicrogons = 0n;
      wallets.isLoaded = false;
    });
    await expect.poll(() => status.innerText()).toBe('Available Capital');
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.isLoaded = true;
    });
    await page.getByRole('button', { name: 'Available Capital', exact: true }).click();
    await expect.poll(() => status.innerText()).toBe('More ARGN Needed');
    await expect
      .poll(() => capitalNotice.innerText())
      .toContain("There's not enough ARGN to fund a seat. Add more below.");
    const argonSection = capitalOverlay.getByTestId('MiningCapitalForm.argonSection');
    await argonSection.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect
      .poll(() => capitalNotice.innerText())
      .toContain("There's only enough ARGN to fund 1 of 2 seats. Add more below.");
    await argonSection.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => capitalNotice.count()).toBe(0);
    await capitalOverlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(() => {
      const { wallets } = window.miningDashboardFixture;
      wallets.miningBotWallet.availableMicrogons = 2_012_000n;
      wallets.miningBotWallet.availableMicronots = 0n;
    });
    await page.getByRole('button', { name: 'Available Capital', exact: true }).click();
    await expect.poll(() => status.innerText()).toBe('More ARGNOT Needed');
    await expect
      .poll(() => capitalNotice.innerText())
      .toContain("There's not enough ARGNOT to fund a seat. Add more below.");
    const argonotSection = capitalOverlay.getByTestId('MiningCapitalForm.argonotSection');
    await argonotSection.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect
      .poll(() => capitalNotice.innerText())
      .toContain("There's only enough ARGNOT to fund 1 of 2 seats. Add more below.");
    await argonotSection.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => capitalNotice.count()).toBe(0);
  });

  it('shows reported capital blockers in the overlay when auction estimates are unavailable', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: basicEmitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { bot, config } = window.miningDashboardFixture;
      Object.assign(config.miningGoals, { type: 'Min', count: 20, percent: 0 });
      bot.state!.auctionSnapshot = undefined;
      bot.state!.maxSeatsReductionReason = 'insufficient-argon-balance';
      bot.state!.isBidInProgress = false;
      basicEmitter.emit('openMiningCapitalOverlay');
    });
    const overlay = page.getByTestId('MiningCapitalOverlay');
    const notice = overlay.getByTestId('MiningCapitalForm.capitalNotice');
    await expect.poll(() => page.getByTestId('MiningDashboard.capitalStatus').innerText()).toBe('More ARGN Needed');
    await expect.poll(() => notice.innerText()).toBe('More ARGN needed to fund mining bids.');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: basicEmitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = 'insufficient-argonot-balance';
      basicEmitter.emit('openMiningCapitalOverlay');
    });
    await expect.poll(() => page.getByTestId('MiningDashboard.capitalStatus').innerText()).toBe('More ARGNOT Needed');
    await expect.poll(() => notice.innerText()).toBe('More ARGNOT needed to stake for mining seats.');
    await page.evaluate(() => {
      // Bids publish before a pending evaluation can replace its previously reported funding blocker.
      const state = window.miningDashboardFixture.bot.state!;
      state.submittedBidRange = null;
      state.maximumBidMicrogonsPerSeat = 600_000n;
      state.winningBids = [];
      state.auctionSnapshot = {
        frameId: 120,
        blockNumber: 24_004,
        seatCount: 3,
        seatGoal: 3,
        bidIncrement: 1_000n,
        minimumBid: 0n,
        micronotsPerSeat: 10_000n,
        availableMinerCount: 3,
        paidBids: [],
        fundedMicrogons: 0n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [2_500_000n, 2_400_000n, 2_300_000n],
        isBiddingOpen: true,
      };
    });
    await expect.poll(() => page.getByTestId('MiningDashboard.capitalStatus').innerText()).toBe('More ARGNOT Needed');
    await expect.poll(() => notice.innerText()).toBe('More ARGNOT needed to stake for mining seats.');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = undefined;
    });
    await expect.poll(() => notice.count()).toBe(0);
  });

  it('shows the current bidding warning at its cause and clears it as bot status changes', async () => {
    await page.evaluate(() => {
      const { bot, wallets, calculator } = window.miningDashboardFixture;
      bot.state!.maximumBidMicrogonsPerSeat = 600_000n;
      bot.state!.auctionSnapshot = {
        frameId: bot.state!.currentFrameId,
        blockNumber: bot.state!.botLastActiveBlockNumber,
        seatCount: 3,
        seatGoal: 3,
        bidIncrement: 1_000n,
        minimumBid: 0n,
        micronotsPerSeat: 10_000n,
        availableMinerCount: 3,
        paidBids: [],
        fundedMicrogons: 0n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [2_000_000n, 900_000n, 500_000n],
        isBiddingOpen: true,
      };
      bot.state!.winningBids = [2_000_000n, 900_000n, 500_000n].map((amount, index) => ({
        address: `synthetic-rival-${index}`,
        microgonsPerSeat: amount,
        maxMicrogonsPerSeat: amount,
        fundedMaxMicrogonsPerSeat: amount,
      }));
      wallets.miningBotWallet.availableMicrogons = 100_000n;
      wallets.miningBotWallet.availableMicronots = 5_001n;
      wallets.isLoaded = false;
      calculator.data.estimatedTransactionFee = 100_000n;
    });
    const bidButton = page.getByRole('button', { name: "Set today's high bid", exact: true });
    const capitalButton = page.getByRole('button', { name: 'Available Capital', exact: true });
    const biddingPanel = page.getByTestId('MiningDashboard.biddingBot').filter({ has: capitalButton });
    const panelBounds = (await biddingPanel.boundingBox())!;
    const bidBounds = (await bidButton.boundingBox())!;
    const capitalBounds = (await capitalButton.boundingBox())!;
    const bidValue = await page.getByTestId('MiningDashboard.submittedBid').innerText();
    const capitalValue = await page.getByTestId('MiningDashboard.botCapital').innerText();
    const normalCapitalBackground = await capitalButton.evaluate(element => getComputedStyle(element).backgroundColor);
    const normalBidBackground = await bidButton.evaluate(element => getComputedStyle(element).backgroundColor);
    await page.evaluate(() => {
      // Allow tooltip hover and focus while the fixed story still blocks commands.
      document.querySelector('main')!.removeAttribute('inert');
      Object.assign(window.miningDashboardFixture.config, {
        miningGoals: { type: 'Min', period: 'Total', count: 10, percent: 0 },
      });
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = 'max-bid-too-low';
    });
    const bidWarning = page.getByTestId('MiningDashboard.bidPriceAlert');
    const capitalWarning = page.getByTestId('MiningDashboard.capitalAlert');
    const seat = page.locator('.seat-grid').getByRole('button', { name: 'A2', exact: true });
    const seatDetails = page.getByText('Seat A2', { exact: true }).locator('..');
    await bidWarning.waitFor();
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Maximum Bid Too Low');
    expect(await bidButton.getByTestId('MiningDashboard.bidPriceAlert').count()).toBe(1);
    expect(await bidButton.boundingBox()).toMatchObject({ width: bidBounds.width, height: bidBounds.height });
    expect(await biddingPanel.boundingBox()).toMatchObject({ width: panelBounds.width, height: panelBounds.height });
    expect(await bidButton.evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe(
      normalBidBackground,
    );
    expect(await capitalWarning.count()).toBe(0);
    await seat.hover();
    await expect.poll(() => seatDetails.isVisible()).toBe(true);
    await bidWarning.hover();
    await expect.poll(() => seatDetails.count()).toBe(0);
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('minimum 10-day return or growth assumptions in Settings');

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = 'insufficient-argon-balance';
      window.miningDashboardFixture.wallets.isLoaded = true;
    });
    await capitalWarning.waitFor();
    expect(await page.getByTestId('MiningDashboard.capitalStatus').innerText()).toBe('More ARGN Needed');
    expect(await capitalButton.getByTestId('MiningDashboard.capitalAlert').count()).toBe(1);
    expect(await capitalButton.boundingBox()).toMatchObject({
      width: capitalBounds.width,
      height: capitalBounds.height,
    });
    expect(await biddingPanel.boundingBox()).toMatchObject({ width: panelBounds.width, height: panelBounds.height });
    expect(await capitalButton.evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe(
      normalCapitalBackground,
    );
    expect(await page.getByTestId('MiningDashboard.botCapital').innerText()).toBe(capitalValue);
    expect(await page.getByTestId('MiningDashboard.submittedBid').innerText()).toBe(bidValue);
    expect(await bidWarning.count()).toBe(0);
    await capitalWarning.hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('You need 0.51 more ARGN to fully fund mining bids and transaction fees.');

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = 'insufficient-argonot-balance';
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicrogons = 611_000n;
    });
    await expect.poll(() => page.getByTestId('MiningDashboard.capitalStatus').innerText()).toBe('More ARGNOT Needed');
    expect(await capitalButton.boundingBox()).toMatchObject({
      width: capitalBounds.width,
      height: capitalBounds.height,
    });
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('You need 0 more ARGNOT to stake for more mining seats.');
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicronots = 9_999n;
    });
    await expect.poll(() => page.getByRole('tooltip').innerText()).toContain('You need 0 more ARGNOT');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.auctionSnapshot!.frameId -= 1;
    });
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('more ARGNOT to stake for more mining seats.');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.auctionSnapshot!.frameId += 1;
    });
    await expect.poll(() => page.getByRole('tooltip').innerText()).toContain('You need 0 more ARGNOT');
    await page.mouse.move(0, 0);
    await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
    await capitalButton.focus();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('more ARGNOT to stake for more mining seats.');

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = undefined;
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicronots = 10_000n;
    });
    await expect.poll(() => capitalWarning.count()).toBe(0);
    await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
    expect(await page.getByTestId('MiningDashboard.capitalStatus').innerText()).toBe('Available Capital');
    expect(await capitalButton.evaluate(element => getComputedStyle(element).backgroundColor)).toBe(
      normalCapitalBackground,
    );
    expect(await bidButton.evaluate(element => getComputedStyle(element).backgroundColor)).toBe(normalBidBackground);
    await page.evaluate(() => {
      const { bot } = window.miningDashboardFixture;
      Object.assign(bot, { isSyncing: true });
      bot.state!.maxSeatsReductionReason = 'max-bid-too-low';
    });
    expect(await bidWarning.count()).toBe(0);
    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.bot, { isSyncing: false });
    });
    await bidWarning.waitFor();
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.currentFrameId -= 1;
    });
    await expect.poll(() => bidWarning.count()).toBe(0);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.currentFrameId += 1;
    });
    await bidWarning.waitFor();
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.isBiddingOpen = false;
    });
    await expect.poll(() => bidWarning.count()).toBe(0);
    expect(await page.getByTestId('MiningDashboard.botCapital').isVisible()).toBe(true);
    expect(await page.getByTestId('MiningDashboard.lowestBid').isVisible()).toBe(true);

    // This existing preview permits keyboard commands; the portfolio preview captures them.
    await page.goto(`${baseUrl}/iframe.html?id=your-current-bid-range--calculated&viewMode=story`, {
      timeout: 30_000,
    });
    const editor = page.getByTestId('MiningHighBidOverlay');
    await editor.waitFor();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="MiningHighBidOverlay"]')?.hasAttribute('inert'),
    );
    await page.evaluate(() =>
      document.querySelectorAll('[inert]').forEach(element => element.removeAttribute('inert')),
    );
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
    await editor.waitFor({ state: 'detached' });
    await seat.focus();
    await expect.poll(() => seatDetails.isVisible()).toBe(true);
    await seat.press('Escape');
    await expect.poll(() => seatDetails.count()).toBe(0);
  });

  it('warns when a submitted maximum loses funding even with the mining goal met', async () => {
    await page.evaluate(() => {
      document.querySelector('main')!.removeAttribute('inert');
      const { bot, config, wallets } = window.miningDashboardFixture;
      Object.assign(config, { miningGoals: { type: 'Min', period: 'Total', count: 0, percent: 0 } });
      Object.assign(bot.state!.auctionSnapshot!, {
        seatGoal: 2,
        paidBids: [100_000n, 100_000n],
        fundedMicrogons: 200_000n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [],
      });
      wallets.miningBotWallet.availableMicrogons = 510_000n;
      bot.state!.maxSeatsReductionReason = 'insufficient-argon-balance';
      bot.state!.winningBids = [
        {
          address: 'synthetic-funded-miner',
          subAccountIndex: 0,
          microgonsPerSeat: 100_000n,
          maxMicrogonsPerSeat: 700_000n,
          fundedMaxMicrogonsPerSeat: 700_000n,
        },
        {
          address: 'synthetic-second-owned-miner',
          subAccountIndex: 1,
          microgonsPerSeat: 100_000n,
          maxMicrogonsPerSeat: 500_000n,
          fundedMaxMicrogonsPerSeat: 500_000n,
        },
        {
          address: 'synthetic-underfunded-rival',
          microgonsPerSeat: 100_000n,
          maxMicrogonsPerSeat: 200_000n,
          fundedMaxMicrogonsPerSeat: 150_000n,
        },
      ];
    });
    const warning = page.getByTestId('MiningDashboard.capitalAlert');
    await expect.poll(() => warning.count()).toBe(0);
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicrogons = 310_001n;
      const bid = window.miningDashboardFixture.bot.state!.winningBids[0];
      bid.fundedMaxMicrogonsPerSeat = 500_000n;
      bid.maxMicrogonsPerSeat = undefined;
    });
    await expect.poll(() => warning.count()).toBe(0);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[0].maxMicrogonsPerSeat = 700_000n;
    });
    await warning.waitFor();
    expect(await page.getByTestId('MiningDashboard.capitalStatus').innerText()).toBe('More ARGN Needed');
    await warning.hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('You need 0.2 more ARGN to cover your current maximum bid.');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = undefined;
    });
    expect(await warning.count()).toBe(1);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[0].fundedMaxMicrogonsPerSeat = undefined;
    });
    // The known maximum and current wallet still establish a shortfall without a funded-cap annotation.
    await expect.poll(() => warning.count()).toBe(1);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[0].fundedMaxMicrogonsPerSeat = 500_000n;
    });
    await warning.waitFor();
    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.bot, { isSyncing: true });
    });
    await expect.poll(() => warning.count()).toBe(0);
    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.bot, { isSyncing: false });
    });
    await warning.waitFor();
    await page.evaluate(() => {
      window.miningDashboardFixture.wallets.miningBotWallet.availableMicrogons = 510_000n;
      window.miningDashboardFixture.bot.state!.winningBids[0].fundedMaxMicrogonsPerSeat = 700_000n;
    });
    await expect.poll(() => warning.count()).toBe(0);
  });

  it('shows the goal seat shortfall at the current blocker, counting renewing seats once', async () => {
    await page.evaluate(async () => {
      document.querySelector('main')!.removeAttribute('inert');
      const { bot, config, client, seats } = window.miningDashboardFixture;
      Object.assign(config, { miningGoals: { type: 'Min', period: 'Total', count: 3, percent: 0 } });
      // Without a current estimate, the bot's reported blocker still supplies goal feedback.
      bot.state!.auctionSnapshot = undefined;
      bot.state!.maxSeatsReductionReason = 'max-bid-too-low';
      seats.frames.find(frame => frame.id === seats.latestFrameId)!.allMinersCount = 100;
      const fetch = client.fetch.bind(client);
      client.fetch = (async (...args) => {
        if (args[0] !== '/mining-frame' || args[1] !== seats.latestFrameId) return fetch(...args);
        const detail = await fetch('/mining-frame', seats.latestFrameId);
        let occupied = 0;
        return {
          ...detail,
          slots: detail.slots.map(slot => ({
            ...slot,
            seats: slot.seats.map(seat => ({
              ...seat,
              miner: seat.miner
                ? { ...seat.miner, address: `synthetic-active-${++occupied}`, isOurs: occupied <= 2 }
                : null,
            })),
          })),
        };
      }) as typeof client.fetch;
      seats.financialRevision = (seats.financialRevision ?? 0) + 1;
    });
    const warning = page.getByTestId('MiningDashboard.bidPriceAlert');
    await warning.waitFor();
    await warning.hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('You need 1 more mining seat to reach your goal.');
    await page.evaluate(() => {
      window.miningDashboardFixture.config.miningGoals.count = 2;
    });
    await expect.poll(() => warning.count()).toBe(0);
    await page.evaluate(() => {
      const { bot, config } = window.miningDashboardFixture;
      config.miningGoals.count = 3;
      bot.state!.winningBids.push({
        address: 'synthetic-active-1',
        subAccountIndex: 0,
        bidPosition: 2,
        microgonsPerSeat: 1_000_000n,
      });
    });
    await warning.waitFor();
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Maximum Bid Too Low');
    await warning.hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('You need 1 more mining seat to reach your goal.');
    await page.evaluate(() => {
      const { bot } = window.miningDashboardFixture;
      bot.state!.winningBids.at(-1)!.address = 'synthetic-new-bid';
    });
    await expect.poll(() => warning.count()).toBe(0);
    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.config, {
        miningGoals: { type: 'MinPercent', period: 'Total', count: 0, percent: 3 },
      });
    });
    expect(await warning.count()).toBe(0);
    await page.evaluate(() => {
      window.miningDashboardFixture.config.miningGoals.percent = 3.1;
    });
    await warning.waitFor();
    await warning.hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('You need 1 more mining seat to reach your 3.1% goal.');
    await page.evaluate(() => {
      const { bot, config, seats } = window.miningDashboardFixture;
      seats.frames.find(frame => frame.id === seats.latestFrameId)!.allMinersCount = 1_250;
      config.miningGoals.percent = 0.56;
      bot.state!.winningBids.push(
        ...Array.from({ length: 4 }, (_, index) => ({
          address: `synthetic-additional-bid-${index}`,
          subAccountIndex: index + 1,
          bidPosition: index + 3,
          microgonsPerSeat: 1_000_000n,
        })),
      );
    });
    await expect.poll(() => warning.count()).toBe(0);
    await page.evaluate(() => {
      window.miningDashboardFixture.config.miningGoals.percent = 0.57;
    });
    await warning.waitFor();
    await warning.hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('You need 1 more mining seat to reach your 0.57% goal.');
    await page.evaluate(() => {
      const { bot, config } = window.miningDashboardFixture;
      config.miningGoals.percent = 10;
      bot.state!.maxSeatsReductionReason = 'insufficient-argon-balance';
    });
    const capitalWarning = page.getByTestId('MiningDashboard.capitalAlert');
    await capitalWarning.waitFor();
    expect(await warning.count()).toBe(0);
    await capitalWarning.hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('You need 118 more mining seats to reach your 10% goal.');
    expect(await page.getByRole('tooltip').innerText()).toContain(
      'more ARGN to fully fund mining bids and transaction fees',
    );
    expect(
      await page
        .getByRole('button', { name: 'Available Capital', exact: true })
        .getByTestId('MiningDashboard.capitalAlert')
        .count(),
    ).toBe(1);
    await page.evaluate(() => {
      window.miningDashboardFixture.config.miningGoals.percent = 0.56;
    });
    await expect.poll(() => capitalWarning.count()).toBe(0);
    await page.evaluate(() => {
      const { bot, config } = window.miningDashboardFixture;
      bot.state!.maxSeatsReductionReason = 'insufficient-argonot-balance';
      config.miningGoals.percent = 10;
    });
    await capitalWarning.waitFor();
    await capitalWarning.hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('more ARGNOT to stake for more mining seats');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { createDeferred } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const { client } = window.miningDashboardFixture;
      client.connectDeferred = createDeferred<void>();
      client.events.emit('ws:disconnected', { source: 'close' });
    });
    await expect.poll(() => capitalWarning.count()).toBe(0);
    await page.evaluate(() => {
      const { bot, client } = window.miningDashboardFixture;
      client.connectDeferred.resolve();
      bot.state = { ...bot.state! };
    });
    await capitalWarning.waitFor();
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = 'max-bid-too-low';
    });
    await warning.waitFor();
    await page.evaluate(() => {
      const { seats } = window.miningDashboardFixture;
      seats.frames = seats.frames.filter(frame => frame.id !== seats.latestFrameId);
    });
    await expect.poll(() => warning.count()).toBe(0);
    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.config, {
        miningGoals: { type: 'Min', period: 'Total', count: 0, percent: 0 },
      });
    });
    expect(await warning.count()).toBe(0);
  });

  it.each(['live', 'frame'] as const)(
    "compares daily goals with today's %s auction instead of active epoch seats",
    async source => {
      await page.evaluate(async source => {
        document.querySelector('main')!.removeAttribute('inert');
        const { bot, config, client, seats } = window.miningDashboardFixture;
        Object.assign(config, { miningGoals: { type: 'Min', period: 'Day', count: 2, percent: 0 } });
        bot.state!.auctionSnapshot = undefined;
        bot.state!.maxSeatsReductionReason = 'max-bid-too-low';
        const winningBids = [
          {
            address: '5SyntheticOurBid1',
            subAccountIndex: 0,
            bidPosition: 0,
            microgonsPerSeat: 1_000_000n,
            maxMicrogonsPerSeat: 1_000_000n,
            fundedMaxMicrogonsPerSeat: 1_000_000n,
            micronotsStakedPerSeat: 5_000_000n,
          },
        ];
        bot.state!.winningBids = winningBids;
        bot.state!.currentAuctionSeatCount = source === 'live' ? 10 : undefined;
        const fetch = client.fetch.bind(client);
        client.fetch = (async (...args) => {
          if (args[0] !== '/mining-frame' || args[1] !== seats.latestFrameId) return fetch(...args);
          const detail = await fetch('/mining-frame', seats.latestFrameId);
          return { ...detail, auctionSeatCount: 10, winningBids };
        }) as typeof client.fetch;
        seats.financialRevision = (seats.financialRevision ?? 0) + 1;
      }, source);
      const warning = page.getByTestId('MiningDashboard.bidPriceAlert');
      await warning.waitFor();
      await warning.hover();
      await expect
        .poll(() => page.getByRole('tooltip').innerText())
        .toContain('You need 1 more mining seat to reach your daily goal.');
      await page.evaluate(() => {
        window.miningDashboardFixture.config.miningGoals.period = 'Total';
      });
      await expect.poll(() => warning.count()).toBe(0);
      await page.evaluate(() => {
        Object.assign(window.miningDashboardFixture.config.miningGoals, {
          period: 'Day',
          type: 'MinPercent',
          percent: 10,
        });
      });
      expect(await warning.count()).toBe(0);
      await page.evaluate(() => {
        window.miningDashboardFixture.config.miningGoals.percent = 10.1;
      });
      await warning.waitFor();
      await warning.hover();
      await expect
        .poll(() => page.getByRole('tooltip').innerText())
        .toContain('You need 1 more mining seat to reach your 10.1% daily goal.');
      await page.evaluate(() => {
        window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = 'insufficient-argon-balance';
      });
      const capitalWarning = page.getByTestId('MiningDashboard.capitalAlert');
      await capitalWarning.waitFor();
      await capitalWarning.hover();
      await expect
        .poll(() => page.getByRole('tooltip').innerText())
        .toContain('You need 1 more mining seat to reach your 10.1% daily goal.');
      await page.evaluate(() => {
        window.miningDashboardFixture.config.miningGoals.percent = 0;
      });
      await expect.poll(() => capitalWarning.count()).toBe(0);
    },
  );

  it('counts down to auction closing and keeps the closing label after closure is recorded', async () => {
    const closesAt = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { TICK_MILLIS } = await browserImport<typeof import('../lib/Env.ts')>('/src-vue/lib/Env.ts');
      const { bot, seats } = window.miningDashboardFixture;
      const detail = await (await bot.getClient()).fetch('/mining-frame', seats.latestFrameId);
      return detail.expectedAuctionCloseTick! * TICK_MILLIS;
    });
    await page.clock.setFixedTime(new Date(closesAt - 5_429_000));
    await page.reload({ waitUntil: 'domcontentloaded' });
    const status = page.getByTestId('MiningDashboard.biddingBot').first().locator('header > div');
    await expect.poll(() => status.innerText()).toBe('Auction will begin closing in 1h, 30m, 29s');

    await page.clock.setFixedTime(new Date(closesAt - 1_829_000));
    await expect.poll(() => status.innerText()).toBe('Auction will begin closing in 30m, 29s');
    await page.clock.setFixedTime(new Date(closesAt - 1_828_000));
    await expect.poll(() => status.innerText()).toBe('Auction will begin closing in 30m, 28s');

    await page.clock.setFixedTime(new Date(closesAt));
    await expect.poll(() => status.innerText()).toBe('Auction is closing');
    await page.goto(`${baseUrl}/iframe.html?id=mining-overview--current-auction-settling&viewMode=story`, {
      waitUntil: 'domcontentloaded',
    });
    await expect.poll(() => status.innerText()).toBe('Auction is closing');
  });

  it('shows the dashboard before the first bid or seat once the bot connects', async () => {
    await page.evaluate(() => {
      const { bot, config, seats } = window.miningDashboardFixture;
      config.hasMiningSeats = false;
      config.hasMiningBids = false;
      seats.frames = [];
      seats.miningCohorts = [];
      seats.pendingBids = { bidCount: 0, microgonsBidTotal: 0n, micronotsStakedTotal: 0n };
      bot.state!.winningBids = [];
      Object.assign(bot, { isReady: false });
    });
    await page.getByTestId('MiningStartingBot').waitFor();
    expect(await page.getByTestId('MiningDashboard').count()).toBe(0);

    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.bot, { isReady: true });
    });
    await page.getByTestId('MiningDashboard').waitFor();
    expect(await page.getByTestId('MiningStartingBot').count()).toBe(0);
    expect(await page.getByTestId('MiningDashboard.winningBids').innerText()).toBe('0');
    expect(await page.getByTestId('MiningDashboard.submittedBid').innerText()).toBe('₳0.00 TO ₳1.90');
    expect(await page.getByTestId('TotalBlocksMined').getAttribute('data-value')).toBe('0');
    await expect.poll(() => page.getByTestId('RecentBlocks').locator('article').count()).toBe(7);
    expect(await page.getByRole('button', { name: 'Adjust Capital', exact: true }).isVisible()).toBe(true);

    await page.evaluate(() => {
      const { bot, config } = window.miningDashboardFixture;
      bot.state!.auctionSnapshot!.minimumBid = 250_000n;
      // Editing local settings does not change the limits already applied by the bot.
      config.biddingRules.lowBidOverride = { frameId: 120, microgonsPerSeat: 700_000n };
      document.querySelector('main')!.removeAttribute('inert');
    });
    await expect.poll(() => page.getByTestId('MiningDashboard.submittedBid').innerText()).toBe('₳0.25 TO ₳1.90');
    await page.getByRole('button', { name: "Set today's high bid", exact: true }).hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('Showing your bot’s low and high bid limits.');
    expect(await page.getByRole('tooltip').innerText()).not.toContain('Showing the last-known complete bid range.');
    await page.mouse.move(0, 0);

    await page.evaluate(() => {
      const { bot, config } = window.miningDashboardFixture;
      config.hasMiningBids = true;
      bot.state!.winningBids = [
        {
          address: '5SyntheticFirstBid',
          subAccountIndex: 0,
          microgonsPerSeat: 900_000n,
          fundedMaxMicrogonsPerSeat: 1_500_000n,
        },
      ];
    });
    await expect.poll(() => page.getByTestId('MiningDashboard.winningBids').innerText()).toBe('1');
    expect(await page.getByTestId('MiningDashboard.submittedBid').innerText()).toBe('₳0.90 TO ₳1.50');
    expect(await page.evaluate(() => window.miningDashboardFixture.config.hasMiningSeats)).toBe(false);
  });

  it('opens Mining Charts by keyboard and switches between accrued, seat cost, revenue, and daily return views', async () => {
    await page.addInitScript(() => performance.setResourceTimingBufferSize(1_000));
    await page.goto(`${baseUrl}/iframe.html?id=mining-overview--returns-history&viewMode=story`, { timeout: 30_000 });
    const overlay = page.getByTestId('MiningReturnsOverlay');
    await overlay.waitFor();
    expect(await page.getByRole('dialog', { name: 'Mining Charts', exact: true }).count()).toBe(1);
    const views = overlay.getByRole('group', { name: 'Mining chart views' });
    expect((await views.getByRole('button').allTextContents()).map(text => text.trim())).toEqual([
      'Accrued Returns',
      'Daily Seat Cost',
      'Daily Revenue',
      'Daily Returns',
    ]);
    expect(await views.getByRole('button', { name: 'Accrued Returns' }).getAttribute('aria-pressed')).toBe('true');
    const caption = overlay.getByText('Total mining reward value in ARGN before bid costs and transaction fees.');
    const captionBounds = await caption.boundingBox();
    const chartBounds = await overlay.locator('[data-chart-history]').boundingBox();
    expect(captionBounds!.y + captionBounds!.height).toBeLessThan(chartBounds!.y);
    expect(await overlay.getByRole('table').count()).toBe(0);
    expect(await overlay.getByRole('group', { name: 'Revenue views' }).count()).toBe(0);
    expect(await page.getByTestId('CapitalCollectedOverlay').count()).toBe(0);
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'View mining returns history' }).focus();
    await page.keyboard.press('Enter');
    await overlay.waitFor();
    await overlay.locator('[data-chart-history]').focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    const details = page.getByLabel('Chart frame details');
    await expect.poll(() => details.innerText()).toContain('Earnings to date');
    expect(await details.innerText()).toContain('1,176 ARGN');
    expect(await details.innerText()).toContain('294 ARGN this frame');
    await expect
      .poll(() => details.getByText('Winning Bid Range', { exact: true }).locator('..').innerText())
      .toContain('₳52.00–₳63.00 / seat');
    const currency = await page.evaluateHandle(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getCurrency } =
        await browserImport<typeof import('../stores/currency.ts')>('/src-vue/stores/currency.ts');
      const currency = getCurrency();
      currency.microgonsPer.USD = 2_000_000n;
      currency.setKey(currency.recordsByKey.USD.key, false);
      return currency;
    });
    await details.getByRole('button', { name: 'Next frame' }).click();
    await expect.poll(() => details.innerText()).toContain('1,512 ARGN');
    expect(await details.innerText()).toContain('336 ARGN this frame');
    await expect
      .poll(() => details.getByText('Winning Bid Range', { exact: true }).locator('..').innerText())
      .toContain('$26.00–$31.50 / seat');
    await details.getByRole('button', { name: 'Previous frame' }).click();
    await expect
      .poll(() => details.getByText('Your Max Bid', { exact: true }).locator('..').innerText())
      .toContain('$29.00 / seat');
    await details.getByRole('button', { name: 'Next frame' }).click();
    await currency.evaluate(currency => currency.setKey(currency.recordsByKey.ARGN.key, false));
    await currency.dispose();
    await details.getByRole('button', { name: 'Close chart details' }).click();

    async function chartState() {
      return await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const chartUrl = performance
          .getEntriesByType('resource')
          .map(item => item.name)
          .find(name => /\/chart__js\.js(?:\?|$)/.test(name))!;
        const { Chart } = await browserImport<typeof import('chart.js')>(chartUrl);
        const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="MiningReturnsOverlay"] canvas')!;
        const chart = Chart.getChart(canvas) as import('chart.js').Chart<'line', { x: number; y: number | null }[]>;
        return {
          values: chart.data.datasets[1].data.map(point => point.y),
          min: chart.scales.y.min,
          max: chart.scales.y.max,
        };
      });
    }

    expect((await chartState()).values.at(-1)).toBe(1512);
    expect((await chartState()).values.slice(0, 4)).toEqual([null, null, null, null]);
    expect((await chartState()).min).toBeCloseTo(-105, 6);
    expect((await chartState()).max).toBeCloseTo(1659, 6);

    // CohortsTable allocates the day's bid cost by elapsed progress: half of 296 ARGN at 50%.
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const frame = getMyMiningSeats().frames.find(frame => frame.id === 120)!;
      Object.assign(frame, {
        progress: 50,
        seatCostTotalFramed: 148_000_000n,
        profit: 188_000_000,
        profitPct: (188 / 148) * 100,
      });
    });
    await views.getByRole('button', { name: 'Daily Seat Cost' }).click();
    // Eight active seats cost 296 ARGN per day, or 370 ARGN each over their ten-day term.
    await expect.poll(async () => (await chartState()).values.at(-1)).toBe(370);
    expect((await chartState()).values[0]).toBeNull();
    await expect.poll(async () => (await chartState()).min).toBeCloseTo(363, 6);
    expect((await chartState()).max).toBeCloseTo(447, 6);
    await overlay.locator('[data-chart-history]').focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => page.getByTestId('MiningRevenueChart.inspectedValue').innerText()).toBe('370 ARGN');
    await details.getByRole('button', { name: 'Close chart details' }).click();

    await views.getByRole('button', { name: 'Daily Revenue' }).click();
    await expect.poll(async () => (await chartState()).values.at(-1)).toBe(336);
    expect((await chartState()).min).toBeCloseTo(12.6, 6);
    expect((await chartState()).max).toBeCloseTo(365.4, 6);
    await overlay.locator('[data-chart-history]').focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => page.getByTestId('MiningRevenueChart.inspectedValue').innerText()).toBe('336 ARGN');
    await details.getByRole('button', { name: 'Close chart details' }).click();

    await views.getByRole('button', { name: 'Daily Returns' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await chartState()).values.at(-1)).toBeCloseTo(127.027, 4);
    expect((await chartState()).values[4]).toBeCloseTo(-4.54545, 4);
    expect((await chartState()).values[0]).toBeNull();
    expect((await views.getByRole('button', { pressed: true }).allTextContents()).map(text => text.trim())).toEqual([
      'Daily Returns',
    ]);
    await overlay.locator('[data-chart-history]').focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => page.getByTestId('MiningRevenueChart.inspectedValue').innerText()).toBe('127.03%');
    await details.getByRole('button', { name: 'Close chart details' }).click();

    // Published history can have a gap while the current financial day still has valid revenue.
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const seats = getMyMiningSeats();
      seats.frames = seats.frames.map(frame => ({
        ...frame,
        isProcessed: frame.id === 119 ? false : frame.isProcessed,
        earningsToDateMicrogons: frame.id >= 119 ? null : frame.earningsToDateMicrogons,
      }));
    });
    await views.getByRole('button', { name: 'Accrued Returns' }).click();
    await expect.poll(async () => (await chartState()).values.slice(-2)).toEqual([null, null]);
    await views.getByRole('button', { name: 'Daily Revenue' }).click();
    await expect.poll(async () => (await chartState()).values.slice(-2)).toEqual([null, 336]);

    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'View mining returns history' }).click();
    await overlay.getByLabel('Earnings history').waitFor();
    expect(await views.getByRole('button', { name: 'Accrued Returns' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('opens capital collected by keyboard and shows daily seat cost with reward details on hover and focus', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-overview--revenue-history&viewMode=story`, { timeout: 30_000 });
    const overlay = page.getByTestId('CapitalCollectedOverlay');
    await overlay.waitFor();
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'View mining revenue history' }).focus();
    await page.keyboard.press('Enter');
    await overlay.waitFor();
    expect(await overlay.getByRole('group', { name: 'Revenue views' }).count()).toBe(0);
    expect(await overlay.getByLabel('Earnings history').count()).toBe(0);
    expect(await page.getByTestId('MiningReturnsOverlay').count()).toBe(0);
    expect(await overlay.getByRole('columnheader').allTextContents()).toEqual([
      'Date',
      'Seats',
      'Relative Cost',
      'Value Received',
      'TDR',
      'APY',
    ]);
    expect(await overlay.innerText()).not.toContain('Mining rewards by completed frame');
    expect(await overlay.innerText()).not.toContain('Current Revenue shows your net return.');
    const expectedDates = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const { TICK_MILLIS } = await browserImport<typeof import('../lib/Env.ts')>('/src-vue/lib/Env.ts');
      return [119, 113].map(id => {
        const frame = getMyMiningSeats().frames.find(frame => frame.id === id)!;
        const date = new Date(frame.firstTick * TICK_MILLIS);
        return `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} at ${date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
      });
    });
    const rows = overlay.locator('tbody tr');
    expect(await rows.count()).toBe(7);
    expect((await rows.first().getByRole('cell').allTextContents()).map(text => text.trim())).toEqual([
      expectedDates[0],
      '7',
      '₳266.00',
      '₳294.00',
      '11.8%',
      '7,248%',
    ]);
    expect((await rows.last().getByRole('cell').allTextContents())[0].trim()).toBe(expectedDates[1]);
    expect(await rows.last().getByRole('cell').nth(4).innerText()).toBe('-3.41%');
    expect(await rows.last().getByRole('cell').nth(5).innerText()).toBe('-0.34%');

    await overlay.getByRole('columnheader', { name: 'Relative Cost', exact: true }).hover();
    await expect.poll(() => page.getByRole('tooltip').innerText()).toContain('Seat bid costs for this financial day');
    expect(await page.getByRole('tooltip').innerText()).toContain('Excludes transaction fees');

    await overlay.getByRole('columnheader', { name: 'APY', exact: true }).hover();
    await expect.poll(() => page.getByRole('tooltip').innerText()).toContain('assuming daily reinvestment');
    expect(await page.getByRole('tooltip').innerText()).toContain(
      'Losses show the actual daily percentage without compounding',
    );
    expect(await page.getByRole('tooltip').innerText()).toContain('transaction fees are charged on its first day');
    await overlay.getByRole('columnheader', { name: 'Value Received', exact: true }).hover();
    await expect
      .poll(() => page.getByRole('tooltip').innerText())
      .toContain('Reward value is in ARGN before bid costs and transaction fees');
    expect(await overlay.innerText()).not.toContain('Reward value is in ARGN');
    await page.mouse.move(0, 0);
    await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
    await rows.first().getByRole('cell').nth(3).hover();
    await expect
      .poll(() => page.getByRole('tooltip').locator('dt').allTextContents())
      .toEqual(['ARGN', 'ARGN Mined', 'ARGN Minted', 'ARGNOT']);
    expect(await page.getByRole('tooltip').locator('dd').allTextContents()).toEqual(['98', '77', '21', '14']);
    await page.mouse.move(0, 0);
    await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
    await rows.nth(1).getByRole('cell').nth(3).focus();
    await expect
      .poll(() => page.getByRole('tooltip').locator('dd').allTextContents())
      .toEqual(['84', '66', '18', '12']);

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const seats = getMyMiningSeats();
      seats.frames = seats.frames.map(frame =>
        frame.id === 119
          ? {
              ...frame,
              microgonsMinedTotal: 77_123_456n,
              microgonsMintedTotal: 21_345_678n,
              micronotsMinedTotal: 14_123_456n,
              microgonValueOfRewards: 296_197_518n,
              seatCostTotalFramed: 0n,
            }
          : frame,
      );
    });
    await expect.poll(() => rows.first().getByRole('cell').nth(2).innerText()).toBe('₳0.00');
    expect(await rows.first().getByRole('cell').nth(3).innerText()).toBe('₳296.20');
    await rows.nth(1).getByRole('cell').nth(3).blur();
    await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
    await rows.first().getByRole('cell').nth(3).hover();
    await expect
      .poll(() => page.getByRole('tooltip').locator('dd').allTextContents())
      .toEqual(['98.469134', '77.123456', '21.345678', '14.123456']);
    await page.mouse.move(0, 0);
    await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
    await overlay.getByRole('columnheader', { name: 'TDR', exact: true }).focus();
    await expect.poll(() => page.getByRole('tooltip').innerText()).toContain('Ten Day Return');
    expect(await page.getByRole('tooltip').innerText()).toContain('without compounding');
    await overlay.getByRole('columnheader', { name: 'TDR', exact: true }).blur();
    await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'View mining revenue history', exact: true }).click();
    await overlay.getByRole('table', { name: 'Mining rewards by frame' }).waitFor();
  });

  it.each(['records', 'empty', 'error'] as const)(
    'replaces the rewards loading panel with %s in the mounted overlay',
    async outcome => {
      await page.evaluate(async outcome => {
        // The overlay's published snapshot is its input boundary; its rendering and pagination remain real.
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const vueUrl = performance
          .getEntriesByType('resource')
          .map(item => item.name)
          .find(name => /\/vue\.js(?:\?|$)/.test(name))!;
        const Vue = await browserImport<typeof import('vue')>(vueUrl);
        const { default: CapitalCollectedOverlay } = await browserImport<
          typeof import('../overlays/mining/CapitalCollectedOverlay.vue')
        >('/src-vue/overlays/mining/CapitalCollectedOverlay.vue');
        const seats = window.miningDashboardFixture.seats;
        const snapshot = Vue.reactive({
          frames: seats.frames.slice(0, 0),
          cohorts: seats.miningCohorts,
          latestFrameId: seats.latestFrameId,
          isLoaded: false,
          isHistoricalMetricsPending: true,
          hasHistoryError: false,
        });
        const host = document.createElement('div');
        document.body.append(host);
        Vue.createApp({ render: () => Vue.h(CapitalCollectedOverlay, { ...snapshot, isOpen: true }) }).mount(host);
        window.addEventListener(
          'publish-mining-rewards',
          () => {
            Object.assign(snapshot, {
              frames: outcome === 'records' ? seats.frames : [],
              isLoaded: true,
              isHistoricalMetricsPending: false,
              hasHistoryError: outcome === 'error',
            });
          },
          { once: true },
        );
      }, outcome);
      const overlay = page.getByTestId('CapitalCollectedOverlay');
      const table = overlay.getByRole('table');
      await expect.poll(() => table.getAttribute('aria-busy')).toBe('true');
      expect(await table.locator('tbody tr').count()).toBe(10);
      expect(await table.locator('tbody td').count()).toBe(60);
      expect(await overlay.getByRole('button', { name: 'Previous', exact: true }).isDisabled()).toBe(true);
      expect(await overlay.getByRole('button', { name: 'Next', exact: true }).isDisabled()).toBe(true);
      await page.evaluate(() => window.dispatchEvent(new Event('publish-mining-rewards')));
      await expect.poll(() => overlay.getByText('Loading mining earnings history…', { exact: true }).count()).toBe(0);
      if (outcome === 'records') {
        expect(await table.getAttribute('aria-busy')).toBe('false');
        expect(await table.locator('tbody tr').count()).toBe(7);
        expect(await table.locator('tbody tr').first().innerText()).toContain('₳294.00');
      } else if (outcome === 'empty') {
        expect(await overlay.innerText()).toContain('No completed mining frames yet.');
      } else {
        expect(await overlay.getByRole('alert').innerText()).toContain('could not be updated');
      }
      expect(await overlay.getByRole('navigation', { name: 'Revenue pagination' }).count()).toBe(0);
    },
  );

  it('paginates completed mining frames and clamps the page after history is republished', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-overview--revenue-history&viewMode=story`, {
      timeout: 30_000,
    });
    const overlay = page.getByTestId('CapitalCollectedOverlay');
    await overlay.getByRole('table', { name: 'Mining rewards by frame' }).waitFor();
    const pageTwoFirstDate = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const { TICK_MILLIS } = await browserImport<typeof import('../lib/Env.ts')>('/src-vue/lib/Env.ts');
      const seats = getMyMiningSeats();
      const frame = seats.frames.find(entry => entry.id === 119)!;
      const olderFrames = Array.from({ length: 12 }, (_, index) => ({
        ...frame,
        id: 97 + index,
        date: `2026-07-${String(index + 1).padStart(2, '0')}`,
        firstTick: Date.UTC(2026, 6, index + 1, 12) / TICK_MILLIS,
      }));
      seats.frames = [...olderFrames, ...seats.frames];
      return new Date(Date.UTC(2026, 6, 9, 12)).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
    });
    await expect.poll(() => overlay.locator('tbody tr').count()).toBe(10);
    expect(await overlay.innerText()).toContain('Page 1 of 2');
    expect(await overlay.getByRole('button', { name: 'Previous', exact: true }).isDisabled()).toBe(true);
    await overlay.getByRole('button', { name: 'Next', exact: true }).click();
    expect(await overlay.innerText()).toContain('Page 2 of 2');
    expect(await overlay.locator('tbody tr').count()).toBe(9);
    expect((await overlay.locator('tbody tr').first().getByRole('cell').allTextContents())[0].trim()).toContain(
      pageTwoFirstDate,
    );
    expect(await overlay.getByRole('button', { name: 'Next', exact: true }).isDisabled()).toBe(true);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const seats = getMyMiningSeats();
      seats.frames = seats.frames.filter(frame => frame.id >= 109);
    });
    await expect.poll(() => overlay.locator('tbody tr').count()).toBe(7);
    expect((await overlay.locator('tbody tr').first().getByRole('cell').allTextContents())[3].trim()).toBe('₳294.00');
    expect(await overlay.getByRole('navigation', { name: 'Revenue pagination' }).count()).toBe(0);
  });

  it('keeps available rewards visible during a history failure and updates the mounted list when records return', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-overview--revenue-history&viewMode=story`, {
      timeout: 30_000,
    });
    const overlay = page.getByTestId('CapitalCollectedOverlay');
    await overlay.getByRole('table', { name: 'Mining rewards by frame' }).waitFor();
    expect(await overlay.locator('tbody tr').first().innerText()).toContain('₳294.00');
    expect(await overlay.locator('tbody tr').first().getByRole('cell').nth(4).innerText()).toBe('11.8%');
    expect(await overlay.locator('tbody tr').first().getByRole('cell').nth(5).innerText()).toBe('7,248%');
    const historicalRates = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const frame = getMyMiningSeats().frames.find(frame => frame.id === 118)!;
      return frame.microgonToArgonot.map(rate => rate.toString());
    });
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      getBot().state!.historyError = 'Synthetic history outage';
      const seats = getMyMiningSeats();
      seats.frames = seats.frames.map(frame => (frame.id === 118 ? { ...frame, isProcessed: false } : frame));
    });
    await expect.poll(() => overlay.getByRole('alert').innerText()).toContain('could not be updated');
    expect(await overlay.locator('tbody tr').first().innerText()).toContain('₳294.00');
    expect(await overlay.locator('tbody tr').nth(1).innerText()).toContain('Unavailable');
    expect(await overlay.locator('tbody tr').nth(1).getByRole('cell').last().getAttribute('colspan')).toBe('4');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      getBot().state!.historyError = undefined;
      getBot().state!.isSyncing = true;
      // The financial snapshot can publish before updateDashboard replaces the displayed frame records.
      getMyMiningSeats().financialProcessedFrames = { 118: true };
    });
    await expect
      .poll(() =>
        overlay.getByText('Mining history is updating. Showing the available records.', { exact: true }).isVisible(),
      )
      .toBe(true);
    expect(await overlay.locator('tbody tr').nth(1).innerText()).toContain('Unavailable');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const seats = getMyMiningSeats();
      seats.frames = seats.frames.map(frame =>
        frame.id === 118 ? { ...frame, isProcessed: true, microgonToArgonot: [] } : frame,
      );
    });
    await expect.poll(() => overlay.locator('tbody tr').nth(1).innerText()).toContain('₳252.00');
    expect(await overlay.locator('tbody tr').nth(1).getByRole('cell').nth(4).innerText()).toBe('--');
    expect(await overlay.locator('tbody tr').nth(1).getByRole('cell').nth(5).innerText()).toBe('--');
    await page.evaluate(async rates => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const seats = getMyMiningSeats();
      seats.frames = seats.frames.map(frame =>
        frame.id === 118 ? { ...frame, microgonToArgonot: rates.map(rate => BigInt(rate)) } : frame,
      );
    }, historicalRates);
    await expect.poll(() => overlay.locator('tbody tr').nth(1).getByRole('cell').nth(4).innerText()).toBe('8.97%');
    expect(await overlay.locator('tbody tr').nth(1).getByRole('cell').nth(5).innerText()).toBe('2,508%');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      getBot().state!.isSyncing = false;
    });
    await expect.poll(() => overlay.getByRole('status').count()).toBe(0);
    expect(await overlay.locator('tbody tr').first().innerText()).toContain('₳294.00');
  });

  it('counts only completed mining terms and preserves the count while history refreshes', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-seats--working&viewMode=story`, { timeout: 30_000 });
    const overlay = page.getByTestId('MiningSeatsOverlay');
    await overlay.waitFor({ timeout: 30_000 });
    const initialCohorts = await page.evaluate(async () => {
      // The published domain accessor is the boundary; the overlay's readiness and filtering remain real.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const seats = getMyMiningSeats();
      const cohorts = seats.miningCohorts;
      seats.isLoaded = false;
      seats.miningCohorts = [];
      return cohorts;
    });
    await overlay.getByRole('button', { name: /(?:--|[\d,]+) Completed$/ }).click();
    await expect.poll(() => overlay.getByRole('status').innerText()).toBe('Loading mining seats…');
    expect(await overlay.locator('tbody tr').count()).toBe(10);
    expect(await overlay.getByRole('button', { name: '-- Completed', exact: true }).count()).toBe(1);
    expect(await overlay.getByRole('button', { name: '-- Working', exact: true }).count()).toBe(1);
    await page.evaluate(async cohorts => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const seats = getMyMiningSeats();
      seats.miningCohorts = cohorts;
      seats.isLoaded = true;
      seats.financialRevision += 1;
    }, initialCohorts);
    await expect.poll(() => overlay.getByText('Completed', { exact: true }).count()).toBe(10);
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });

    const completedSeats = page.getByRole('button', { name: 'View completed mining seats' });
    const workingSeats = page.getByRole('button', { name: 'View working mining seats' });
    await expect.poll(() => completedSeats.locator('span').innerText()).toBe('70');
    expect(await completedSeats.locator('label').innerText()).toBe('Completed Seats');
    expect(await workingSeats.locator('span').innerText()).toBe('63');
    expect(await workingSeats.locator('label').innerText()).toBe('Working Seats');

    const cohorts = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      getBot().historicalDbProgress = 50;
      const seats = getMyMiningSeats();
      const cohorts = seats.miningCohorts;
      seats.miningCohorts = [];
      return cohorts;
    });
    await expect.poll(() => completedSeats.locator('span').getAttribute('class')).toContain('opacity-75');
    expect(await completedSeats.locator('span').innerText()).toBe('70');
    expect(await workingSeats.locator('span').innerText()).toBe('63');
    await page.evaluate(async cohorts => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const seats = getMyMiningSeats();
      seats.miningCohorts = cohorts;
      seats.latestFrameId = 129;
      getBot().historicalDbProgress = 100;
    }, cohorts);
    await expect.poll(() => completedSeats.locator('span').getAttribute('class')).not.toContain('opacity-75');
    expect(await completedSeats.locator('span').innerText()).toBe('70');

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      getMyMiningSeats().latestFrameId = 130;
    });
    await expect.poll(() => completedSeats.locator('span').innerText()).toBe('133');
  });

  it('opens only completed seats from Completed Seats and paginates both seat views at 10 results', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-seats--working&viewMode=story`, { timeout: 30_000 });
    const overlay = page.getByTestId('MiningSeatsOverlay');
    await overlay.waitFor({ timeout: 30_000 });
    expect(await overlay.getByRole('heading', { name: 'Your Mining Seats', exact: true }).count()).toBe(1);
    await page.evaluate(async () => {
      // Calendar dates are an external timeline boundary; range selection and formatting remain real.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMining, getMiningFrames } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      getMiningFrames().getFrameDate = frameId => new Date(2026, 7, frameId - 100, 12);
      const mining = getMining();
      const fetchSeats = mining.fetchCurrentMiningSeats.bind(mining);
      mining.fetchCurrentMiningSeats = async (...args) =>
        (await fetchSeats(...args)).map(slot => ({
          ...slot,
          seats: slot.seats.map(seat => {
            if (seat.id !== 'A2') return seat;
            return { ...seat, miner: { ...seat.miner!, bidAmount: 3_000_000n } };
          }),
        }));
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const cohort = getMyMiningSeats().miningCohorts.find(cohort => cohort.id === 120)!;
      cohort.microgonsBidPerSeat = 127_000_000n / 63n;
    });
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });

    await page.getByRole('button', { name: 'View completed mining seats' }).click();
    await overlay.waitFor();
    await expect.poll(() => overlay.locator('tbody tr').getByText('Completed', { exact: true }).count()).toBe(10);
    const completed = overlay.getByRole('button', { name: /^[\d,]+ Completed$/ });
    const working = overlay.getByRole('button', { name: /^[\d,]+ Working$/ });
    const rows = overlay.locator('tbody tr');
    const pagination = overlay.getByRole('navigation', { name: 'Mining seats pagination' });
    const next = pagination.getByRole('button', { name: 'Next', exact: true });
    await expect.poll(() => completed.getAttribute('aria-pressed')).toBe('true');
    expect(await completed.innerText()).toBe('70 Completed');
    expect(
      (await overlay.getByRole('group', { name: 'Mining seat views' }).getByRole('button').allTextContents()).map(
        label => label.trim(),
      ),
    ).toEqual(['70 Completed', '63 Working']);
    await expect.poll(() => rows.count()).toBe(10);
    expect(await pagination.innerText()).toContain('Page 1 of 7');
    expect(await overlay.getByRole('columnheader', { name: 'Date Range', exact: true }).count()).toBe(1);
    expect(await rows.first().locator('td').first().innerText()).toBe('Aug 10–20, 2026');
    expect(await rows.first().locator('td').nth(3).innerText()).toBe('₳1.60');
    expect(await rows.first().locator('td').nth(2).innerText()).toBe('₳2.00');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      getMyMiningSeats().financialCohortFrames.find(
        frame => frame.cohortId === 110 && frame.frameId === 111,
      )!.microgonToArgonot = [];
    });
    await expect.poll(() => rows.first().locator('td').nth(3).innerText()).toBe('Pending history');
    expect(await rows.first().locator('td').nth(2).innerText()).toBe('₳2.00');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      getMyMiningSeats().financialCohortFrames.find(
        frame => frame.cohortId === 110 && frame.frameId === 111,
      )!.microgonToArgonot = [3_000_000n, 4_000_000n];
    });
    await expect.poll(() => rows.first().locator('td').nth(3).innerText()).toBe('₳1.60');
    expect((await overlay.getByRole('columnheader').allTextContents()).map(label => label.trim())).toEqual([
      'Date Range',
      'Seat',
      'Amount Bid',
      'Amount Earned',
      'TDR',
      'APY',
      'Remaining',
    ]);
    // Completed seats use the closing mark for their full term return.
    expect(await rows.first().locator('td').nth(4).innerText()).toBe('28.6%');
    expect(await rows.first().locator('td').nth(5).innerText()).toBe('9,999+%');

    const table = overlay.getByRole('table', { name: 'Your completed mining seats' });
    const title = overlay.locator(':scope > h2:not(.sr-only)');
    const overlayHeights: number[] = [];
    for (const height of [900, 1400]) {
      await page.setViewportSize({ width: 1280, height });
      const overlayBounds = await overlay.boundingBox();
      const paginationBounds = await pagination.boundingBox();
      overlayHeights.push(overlayBounds!.height);
      expect(overlayBounds!.y + overlayBounds!.height - paginationBounds!.y - paginationBounds!.height).toBeCloseTo(
        21,
        0,
      );
    }
    expect(overlayHeights[1]).toBeCloseTo(overlayHeights[0], 0);
    for (const width of [1280, 1100]) {
      await page.setViewportSize({ width, height: 700 });
      const titleBefore = await title.boundingBox();
      const geometry = await table.evaluate(table => {
        const overlay = table.closest('[data-testid="MiningSeatsOverlay"]')!;
        const title = overlay.querySelector('h2:not(.sr-only)')!;
        const pagination = overlay.querySelector('nav')!;
        const head = table.querySelector('thead')!;
        const row = table.querySelector('tbody tr')!;
        const cells = row.querySelectorAll('td');
        let scroller = table.parentElement!;
        while (!['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)) {
          scroller = scroller.parentElement!;
        }

        scroller.scrollTop = 0;
        const bounds = scroller.getBoundingClientRect();
        const tableBounds = table.getBoundingClientRect();
        const initialHeadTop = head.getBoundingClientRect().top;
        const rightEdge =
          overlay.getBoundingClientRect().right - parseFloat(getComputedStyle(overlay).borderRightWidth);
        const initial = {
          topGap: initialHeadTop - bounds.top,
          rightInset: rightEdge - bounds.right,
          tableLeftInset: tableBounds.left - bounds.left,
          tableWidth: tableBounds.width,
          contentWidth: scroller.clientWidth,
          titleLeftInset: title.getBoundingClientRect().left - bounds.left,
          titleRightInset: rightEdge - title.getBoundingClientRect().right,
          titlePadding: [getComputedStyle(title).paddingLeft, getComputedStyle(title).paddingRight],
          cellPadding: [getComputedStyle(cells[0]).paddingLeft, getComputedStyle(cells[cells.length - 1]).paddingRight],
          paginationPadding: [getComputedStyle(pagination).paddingLeft, getComputedStyle(pagination).paddingRight],
          rowHeight: row.getBoundingClientRect().height,
          cellsOverflow: [...cells].some(cell => cell.scrollWidth > cell.clientWidth),
          cellAlignment: [...cells].map(cell => getComputedStyle(cell).textAlign),
          headingAlignment: [...head.querySelectorAll('th')].map(cell => getComputedStyle(cell).textAlign),
        };

        scroller.scrollTop = 1;
        const initialScroll = initialHeadTop - head.getBoundingClientRect().top;
        scroller.scrollTop = 80;
        const pinnedTop = head.getBoundingClientRect().top;
        const rowTop = row.getBoundingClientRect().top;
        scroller.scrollTop = 160;
        const headBounds = head.getBoundingClientRect();
        const firstHeading = head.querySelector('th')!.getBoundingClientRect();
        const headerAboveRows =
          document.elementFromPoint(firstHeading.left + 4, headBounds.top + headBounds.height / 2)?.closest('thead') ===
          head;
        const scrolling = {
          initialScroll,
          pinnedInset: pinnedTop - bounds.top,
          pinnedMovement: headBounds.top - pinnedTop,
          rowsScrolled: rowTop - row.getBoundingClientRect().top,
          headerAboveRows,
        };
        scroller.scrollTop = scroller.scrollHeight;
        return { ...initial, ...scrolling };
      });
      expect(geometry.topGap).toBeCloseTo(2, 0);
      expect(geometry.tableLeftInset).toBeCloseTo(0, 0);
      expect(geometry.tableWidth).toBeCloseTo(geometry.contentWidth, 0);
      expect(geometry.titleLeftInset).toBeCloseTo(0, 0);
      expect(geometry.titleRightInset).toBeCloseTo(0, 0);
      expect(geometry.rightInset).toBeCloseTo(0, 0);
      expect(geometry.pinnedInset).toBeCloseTo(0, 0);
      expect(geometry.pinnedMovement).toBeCloseTo(0, 0);
      expect(geometry).toMatchObject({
        titlePadding: ['20px', '20px'],
        cellPadding: ['20px', '20px'],
        paginationPadding: ['20px', '20px'],
        rowHeight: 44,
        cellsOverflow: false,
        cellAlignment: ['left', 'left', 'left', 'left', 'left', 'left', 'right'],
        headingAlignment: ['left', 'left', 'left', 'left', 'left', 'left', 'right'],
        initialScroll: 1,
        rowsScrolled: 0,
        headerAboveRows: true,
      });
      const overlayBounds = await overlay.boundingBox();
      const lastRow = await rows.last().boundingBox();
      const paginationBounds = await pagination.boundingBox();
      expect(lastRow!.y).toBeGreaterThan(titleBefore!.y + titleBefore!.height);
      expect(paginationBounds!.y + paginationBounds!.height).toBeLessThan(overlayBounds!.y + overlayBounds!.height);
      expect(await title.boundingBox()).toEqual(titleBefore);
    }

    await rows.first().hover();
    const seatTooltip = page.getByText('Seat A1', { exact: true }).locator('../..');
    await expect.poll(() => seatTooltip.isVisible()).toBe(true);
    expect(await seatTooltip.innerText()).toContain('Winning Bid Price');
    await page.mouse.move(0, 0);
    await expect.poll(() => seatTooltip.count()).toBe(0);

    for (let pageNumber = 2; pageNumber <= 7; pageNumber += 1) {
      await next.click();
      await expect.poll(() => rows.count()).toBe(10);
      expect(await pagination.innerText()).toContain(`Page ${pageNumber} of 7`);
      expect(await rows.getByText('Completed', { exact: true }).count()).toBe(10);
      expect(await rows.first().locator('td').nth(1).innerText()).toBe(`A${(pageNumber - 1) * 10 + 1}`);
      expect(await rows.last().locator('td').nth(1).innerText()).toBe(`A${pageNumber * 10}`);
    }
    expect(await next.isDisabled()).toBe(true);

    await working.click();
    await expect.poll(() => rows.count()).toBe(10);
    await expect.poll(() => rows.nth(1).locator('td').nth(2).innerText()).toBe('₳3.00');
    expect(await rows.first().locator('td').nth(3).innerText()).toBe('₳1.70');
    expect(await completed.innerText()).toBe('70 Completed');
    expect(await pagination.innerText()).toContain('Page 1 of 7');
    expect(await rows.getByText('Completed', { exact: true }).count()).toBe(0);
    // The live ARGNOT mark is 1 ARGN: 1.4 recorded + 93.8% of 5 in term rewards, against a 2.1 cost.
    expect(await rows.first().locator('td').nth(4).innerText()).toBe('190%');
    expect(await rows.first().locator('td').nth(5).innerText()).toBe('9,999+%');
    expect(await rows.nth(1).locator('td').nth(2).innerText()).toBe('₳3.00');
    expect(await rows.nth(1).locator('td').nth(4).innerText()).toBe('96.5%');

    for (let pageNumber = 2; pageNumber <= 7; pageNumber += 1) {
      await next.click();
      expect(await pagination.innerText()).toContain(`Page ${pageNumber} of 7`);
    }
    await expect.poll(() => rows.count()).toBe(3);
    expect(await rows.first().locator('td').nth(1).innerText()).toBe('A61');
    expect(await rows.last().locator('td').nth(1).innerText()).toBe('A63');
    expect(await next.isDisabled()).toBe(true);
    await page.setViewportSize({ width: 1280, height: 1400 });
    await pagination.scrollIntoViewIfNeeded();
    const partialPageBounds = await overlay.boundingBox();
    const paginationBounds = await pagination.boundingBox();
    expect(partialPageBounds!.height).toBeCloseTo(overlayHeights[0], 0);
    expect(
      partialPageBounds!.y + partialPageBounds!.height - paginationBounds!.y - paginationBounds!.height,
    ).toBeCloseTo(21, 0);
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'View working mining seats' }).click();
    await expect.poll(() => working.getAttribute('aria-pressed')).toBe('true');
    expect(await pagination.innerText()).toContain('Page 1 of 7');
    expect(await rows.count()).toBe(10);

    for (const range of [
      { year: 2026, month: 7, day: 28, label: 'Aug 28–Sep 7, 2026' },
      { year: 2026, month: 11, day: 28, label: 'Dec 28, 2026–Jan 7, 2027' },
      { year: 2026, month: 7, day: 20, label: 'Aug 20, 2026', sameDay: true },
    ]) {
      await page.evaluate(async ({ year, month, day, sameDay }) => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getMiningFrames } =
          await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
        const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
          '/src-vue/stores/myMiningSeats.ts',
        );
        const { NetworkConfig } =
          await browserImport<typeof import('../../core/src/NetworkConfig.ts')>('/core/src/NetworkConfig.ts');
        const { TICK_MILLIS } = await browserImport<typeof import('../lib/Env.ts')>('/src-vue/lib/Env.ts');
        getMiningFrames().getFrameDate = frameId => {
          if (sameDay) {
            return new Date(
              new Date(year, month, day, 12).getTime() +
                (frameId - 120) * NetworkConfig.rewardTicksPerFrame * TICK_MILLIS,
            );
          }
          return new Date(year, month, day + frameId - 120, 12);
        };
        getMyMiningSeats().financialRevision += 1;
      }, range);
      await expect.poll(() => rows.first().locator('td').first().innerText()).toBe(range.label);
      const fit = await rows.first().evaluate(row => ({
        height: row.getBoundingClientRect().height,
        overflows: [...row.querySelectorAll('td')].some(cell => cell.scrollWidth > cell.clientWidth),
      }));
      expect(fit).toEqual({ height: 44, overflows: false });
    }
  });

  it('keeps working seats available when completed history fails and loads the missing seats on retry', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-seats--working&viewMode=story`, { timeout: 30_000 });
    const overlay = page.getByTestId('MiningSeatsOverlay');
    await overlay.waitFor();
    await page.evaluate(async () => {
      // Only the external history transport fails; pagination and seat selection remain real.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const bot = getBot();
      const client = await bot.getClient();
      const fetch = client.fetch.bind(client);
      client.fetch = (async (...args) => {
        if (args[0] === '/mining-frame' && args[1] === 110) throw new Error('Synthetic history outage');
        return fetch(...args);
      }) as typeof client.fetch;
      bot.getClient = async () => client;
    });
    await overlay.getByRole('button', { name: /^[\d,]+ Completed$/ }).click();
    await expect
      .poll(() => overlay.getByRole('alert').innerText())
      .toContain('Seat history is temporarily unavailable');
    const rows = overlay.locator('tbody tr');
    expect(await rows.count()).toBe(0);
    await overlay.getByRole('button', { name: '63 Working', exact: true }).click();
    await expect.poll(() => rows.count()).toBe(10);
    expect(await rows.getByText('Completed', { exact: true }).count()).toBe(0);
    expect(await overlay.getByRole('alert').count()).toBe(0);
    await overlay.getByRole('button', { name: '70 Completed', exact: true }).click();
    await expect.poll(() => overlay.getByRole('alert').count()).toBe(1);

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const client = await getBot().getClient();
      const fetch = client.fetch.bind(client);
      client.fetch = (async (...args) => {
        if (args[0] !== '/mining-frame' || args[1] !== 110) return fetch(...args);
        // A frame snapshot contains other cohorts and miners too; neither belongs in this page.
        const active = await fetch('/mining-frame', 120);
        const historical = active.slots[0].seats.slice(0, 1).flatMap(seat =>
          Array.from({ length: 70 }, (_, index) => ({
            ...seat,
            id: `A${index + 1}`,
            index,
            miner: { ...seat.miner!, startingFrameId: 110 },
          })),
        );
        return {
          ...active,
          frameId: 110,
          slots: [
            {
              slotId: 0,
              seats: [
                ...active.slots[0].seats,
                ...historical,
                {
                  ...historical[0],
                  miner: { ...historical[0].miner, isOurs: false },
                },
              ],
            },
          ],
        };
      }) as typeof client.fetch;
    });
    await overlay.getByRole('button', { name: 'Try Again', exact: true }).click();
    await expect.poll(() => rows.count()).toBe(10);
    expect(await rows.getByText('Completed', { exact: true }).count()).toBe(10);
    expect(await overlay.getByRole('alert').count()).toBe(0);
  });

  it('finishes a slow history page while live seat refreshes continue', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-seats--working&viewMode=story`, { timeout: 30_000 });
    const overlay = page.getByTestId('MiningSeatsOverlay');
    await overlay.waitFor();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const { getMining } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const fixture: Window['miningSeatHistoryFixture'] = {
        seats: getMyMiningSeats(),
        historyRequests: 0,
        liveSeatRefreshes: 0,
      };
      window.miningSeatHistoryFixture = fixture;
      const mining = getMining();
      const fetchSeats = mining.fetchCurrentMiningSeats.bind(mining);
      mining.fetchCurrentMiningSeats = async (...args) => {
        const seats = await fetchSeats(...args);
        fixture.liveSeatRefreshes += 1;
        return seats;
      };
      const client = await getBot().getClient();
      const fetch = client.fetch.bind(client);
      client.fetch = (async (...args) => {
        if (args[0] === '/mining-frame' && args[1] === 110) {
          fixture.historyRequests += 1;
          await new Promise<void>(resolve => {
            fixture.releaseSeatHistory ??= resolve;
          });
        }
        return fetch(...args);
      }) as typeof client.fetch;
      getBot().getClient = async () => client;
    });
    await overlay.getByRole('button', { name: /^[\d,]+ Completed$/ }).click();
    await expect.poll(() => page.evaluate(() => window.miningSeatHistoryFixture.historyRequests)).toBe(1);
    const table = overlay.getByRole('table');
    expect(await table.getAttribute('aria-busy')).toBe('true');
    expect(await table.locator('tbody tr').count()).toBe(10);
    expect(await table.locator('tbody td').count()).toBe(70);
    expect(await overlay.getByRole('button', { name: 'Previous', exact: true }).isDisabled()).toBe(true);
    expect(await overlay.getByRole('button', { name: 'Next', exact: true }).isDisabled()).toBe(true);
    const skeleton = table.locator('tbody span').first();
    expect(await skeleton.evaluate(element => getComputedStyle(element, '::after').animationName)).not.toBe('none');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await skeleton.evaluate(element => getComputedStyle(element, '::after').animationName)).toBe('none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    // The producer publishes a new financial revision while its chain seat membership stays the same.
    await page.evaluate(() => {
      window.miningSeatHistoryFixture.seats.financialRevision += 1;
    });
    await expect.poll(() => page.evaluate(() => window.miningSeatHistoryFixture.liveSeatRefreshes)).toBeGreaterThan(0);
    await page.evaluate(() => window.miningSeatHistoryFixture.releaseSeatHistory!());
    await expect.poll(() => overlay.locator('tbody tr').count()).toBe(10);
    expect(await overlay.getByText('Completed', { exact: true }).count()).toBe(10);
    expect(await table.getAttribute('aria-busy')).toBe('false');
    expect(await overlay.getByRole('button', { name: 'Next', exact: true }).isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.miningSeatHistoryFixture.historyRequests)).toBe(1);
    expect(await overlay.getByRole('alert').count()).toBe(0);
  });

  it('moves working seats into Completed Seats when a live cohort finishes without history access', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-seats--working&viewMode=story`, { timeout: 30_000 });
    const overlay = page.getByTestId('MiningSeatsOverlay');
    await overlay.waitFor();
    const rows = overlay.locator('tbody tr');
    await expect.poll(() => rows.count()).toBe(10);
    const dateRangeBefore = await rows.first().locator('td').first().innerText();
    await overlay.getByRole('button', { name: /^[\d,]+ Completed$/ }).click();
    await expect.poll(() => rows.getByText('Completed', { exact: true }).count()).toBe(10);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMining, getMiningFrames } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const client = await getBot().getClient();
      client.fetch = async () => {
        throw new Error('Synthetic history outage');
      };
      getBot().getClient = async () => client;
      getMining().fetchCurrentMiningSeats = async () => [];
      const seats = getMyMiningSeats();
      seats.miningCohorts.find(cohort => cohort.id === 120)!.progress = 100;
      seats.latestFrameId = 130;
      getMiningFrames().currentFrameId = 130;
      seats.financialRevision += 1;
    });
    await expect.poll(() => rows.getByText('Completed', { exact: true }).count()).toBe(10);
    expect(await rows.first().locator('td').nth(1).innerText()).toBe('A1');
    expect(await rows.first().locator('td').first().innerText()).toBe(dateRangeBefore);
    expect(await rows.first().locator('td').nth(3).innerText()).toBe('₳1.70');
    expect(await overlay.getByRole('alert').count()).toBe(0);
    expect(await overlay.getByRole('button', { name: '133 Completed', exact: true }).count()).toBe(1);
    await overlay.getByRole('button', { name: '0 Working', exact: true }).click();
    await expect.poll(() => overlay.innerText()).toContain('You do not have any working mining seats.');
  });

  it('retains loaded seats during a live refresh failure and clamps pagination after retry', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-seats--working&viewMode=story`, { timeout: 30_000 });
    const overlay = page.getByTestId('MiningSeatsOverlay');
    await overlay.waitFor();
    const rows = overlay.locator('tbody tr');
    await expect.poll(() => rows.count()).toBe(10);
    for (let pageNumber = 2; pageNumber <= 7; pageNumber += 1) {
      await overlay.getByRole('button', { name: 'Next', exact: true }).click();
    }
    await expect.poll(() => rows.count()).toBe(3);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMining } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const mining = getMining();
      const slots = await mining.fetchCurrentMiningSeats('5SyntheticMiningBot');
      let shouldFail = true;
      mining.fetchCurrentMiningSeats = async () => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error('Synthetic chain outage');
        }
        return slots.map(slot => ({ ...slot, seats: slot.seats.slice(0, 1) }));
      };
      getMyMiningSeats().financialRevision += 1;
    });
    await expect
      .poll(() => overlay.getByRole('alert').innerText())
      .toContain('Working seats are temporarily unavailable');
    expect(await rows.count()).toBe(3);
    expect(await rows.first().locator('td').nth(1).innerText()).toBe('A61');
    await overlay.getByRole('button', { name: 'Try Again', exact: true }).click();
    await expect.poll(() => rows.count()).toBe(1);
    expect(await rows.first().locator('td').nth(1).innerText()).toBe('A1');
    expect(await overlay.getByRole('button', { name: '70 Completed', exact: true }).count()).toBe(1);
    expect(await overlay.getByRole('button', { name: '1 Working', exact: true }).count()).toBe(1);
    expect(await overlay.getByRole('navigation', { name: 'Mining seats pagination' }).count()).toBe(0);
    expect(await overlay.getByRole('alert').count()).toBe(0);
  });

  it('shows an actionable return-settings error and clears it when the bot becomes ready', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-overview--return-settings-required&viewMode=story`);
    const instruction = page.getByText(
      'Update Argon Desktop and save your minimum 10-day return in Bot Settings before bidding.',
      { exact: false },
    );
    await instruction.waitFor();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      getBot().restart = async () => {
        throw new Error('Synthetic build failure');
      };
      document.querySelectorAll('[inert]').forEach(element => element.removeAttribute('inert'));
    });
    const restart = page.getByRole('button', { name: 'Restart', exact: true });
    await restart.click();
    await expect.poll(() => restart.isEnabled()).toBe(true);
    expect(await instruction.isVisible()).toBe(true);
    expect(
      await page
        .getByText('Your server has encountered an unknown error. Restarting might resolve it.', { exact: false })
        .count(),
    ).toBe(0);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      Object.assign(getBot(), { isReady: true, isBroken: false, serverError: null });
    });
    await instruction.waitFor({ state: 'hidden' });
    await page.getByTestId('MiningDashboard').waitFor();
  });

  it('uses the shared centered, draggable settings overlay for setup and preserves funding calculations', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const vueUrl = performance
        .getEntriesByType('resource')
        .map(item => item.name)
        .find(name => /\/vue\.js(?:\?|$)/.test(name))!;
      const Vue = await browserImport<typeof import('vue')>(vueUrl);
      const { MiningSetupStatus } = await browserImport<typeof import('../interfaces/IConfig.ts')>(
        '/src-vue/interfaces/IConfig.ts',
      );
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const fixture = window.miningDashboardFixture;
      fixture.config.miningSetupStatus = MiningSetupStatus.Checklist;
      Object.assign(fixture.config, { hasSavedBiddingRules: false });
      await Vue.nextTick();
      Object.assign(fixture.config.biddingRules, {
        minimumTenDayReturnPct: 50,
        argonCirculationGrowthPctMax: 200,
        argonotPriceChangePctMax: 300,
      });
      fixture.calculator.data.microgonsToMineThisSeat = 3_000_000n;
      fixture.config.biddingRules.initialCapitalCommitment = 4_000_000n;
      Object.assign(fixture.calculator.data, {
        currentMicronotsForBid: 10_000n,
        microgonExchangeRateTo: { USD: 1_000_000n, ARGNOT: 2_000_000n },
      });
      fixture.originalRules = JsonExt.stringify(fixture.config.biddingRules);
      (fixture.calculator.load as Mock<BiddingCalculator['load']>).mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            fixture.rejectSettingsLoad = () => reject(new Error('Synthetic frame load failure'));
          }),
      );
      fixture.config.saveBiddingRules = async () => undefined;
      fixture.bot.loadServerConfig = async () => {
        throw new Error('Setup must use local rules');
      };
      fixture.bot.resyncBiddingRules = async () => {
        throw new Error('Setup must not upload rules');
      };
      emitter.emit('openBotEditOverlay');
    });
    const panel = page.locator('.BotEditOverlay');
    await panel.getByText('Loading...', { exact: true }).waitFor();
    await panel
      .getByRole('button', { name: 'Save', exact: true })
      .evaluate(button => (button as HTMLButtonElement).click());
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct)).toBe(
      50,
    );
    expect(await panel.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(true);
    await page.evaluate(() => window.miningDashboardFixture.rejectSettingsLoad?.());
    await panel.getByRole('button', { name: 'Try Again', exact: true }).waitFor();
    expect(await panel.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(true);
    await page.evaluate(() => {
      window.miningDashboardFixture.calculator.data.microgonsToMineThisSeat = 3_000_000n;
    });
    await panel.getByRole('button', { name: 'Try Again', exact: true }).click();
    await panel.getByText('Minimum 10-Day Return', { exact: true }).waitFor();
    const bounds = (await panel.boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(Math.abs(bounds.x + bounds.width / 2 - viewport.width / 2)).toBeLessThan(2);
    expect(Math.abs(bounds.y + bounds.height / 2 - viewport.height / 2)).toBeLessThan(2);
    const header = (await panel.getByRole('heading', { name: 'Edit Bot Settings', exact: true }).boundingBox())!;
    await page.mouse.move(header.x + 200, header.y + 20);
    await page.mouse.down();
    await page.mouse.move(header.x + 220, header.y + 30);
    await page.mouse.up();
    const moved = (await panel.boundingBox())!;
    expect(moved.x - bounds.x).toBeCloseTo(20, 0);
    expect(moved.y - bounds.y).toBeCloseTo(10, 0);
    expect(await panel.innerText()).not.toMatch(/Capital to Commit|Capital Committed|Return on Capital/);
    expect(
      await page.evaluate(() => {
        const rules = window.miningDashboardFixture.config.biddingRules;
        return [rules.initialMicrogonRequirement.toString(), rules.initialMicronotRequirement.toString()];
      }),
    ).toEqual(['3800000', '20000']);

    expect(await panel.getByText('Take our quick mining tour', { exact: true }).count()).toBe(0);
    expect(await panel.getByRole('button', { name: 'Start Tour', exact: true }).count()).toBe(0);
    expect(await page.locator('.BotTour').count()).toBe(0);
    expect(await panel.getByTestId('EditBoxOverlay').count()).toBe(0);
    expect(await panel.getByTestId('MiningConfig.circulationGrowth').count()).toBe(1);
    expect(await panel.getByTestId('MiningConfig.argonotGrowth').count()).toBe(1);
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct)).toBe(
      50,
    );
    await panel.getByTestId('MiningConfig.minimumTenDayReturn').getByTestId('input-number').fill('200');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const rules = window.miningDashboardFixture.config.biddingRules;
          return [rules.initialMicrogonRequirement.toString(), rules.initialMicronotRequirement.toString()];
        }),
      )
      .toEqual(['3600000', '40000']);
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
        const fixture = window.miningDashboardFixture;
        return JsonExt.stringify(fixture.config.biddingRules) === fixture.originalRules;
      }),
    ).toBe(true);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openBotEditOverlay');
    });
    await panel.getByText('Minimum 10-Day Return', { exact: true }).waitFor();
    await panel.getByRole('button', { name: 'Save', exact: true }).click();
    await panel.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct)).toBe(
      50,
    );
  });

  it('preserves the return target on cancel and keeps remotely applied rules after local save failure', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const fixture = window.miningDashboardFixture;
      Object.assign(fixture.config.biddingRules, {
        minimumTenDayReturnPct: 50,
        argonCirculationGrowthPctMax: 200,
        argonotPriceChangePctMax: 300,
      });
      fixture.calculator.data.microgonsToMineThisSeat = 3_000_000n;
      Object.assign(fixture.config, { hasSavedBiddingRules: true });
      fixture.originalRules = JsonExt.stringify(fixture.config.biddingRules);
      fixture.bot.loadServerConfig = async () => {
        fixture.config.biddingRules = JsonExt.parse<IBiddingRules>(fixture.savedRules ?? fixture.originalRules!);
      };
      fixture.config.biddingRules.minimumTenDayReturnPct = 75;
      fixture.bot.resyncBiddingRules = async () => {
        fixture.savedRules = JsonExt.stringify(fixture.config.biddingRules);
      };
      (fixture.calculator.load as Mock<BiddingCalculator['load']>).mockRejectedValueOnce(
        new Error('Synthetic frame load failure'),
      );
      emitter.emit('openBotEditOverlay');
    });
    const overlay = page.locator('.BotEditOverlay');
    await overlay.getByText('Failed to load bidding rules. Please try again.').waitFor();
    expect(await overlay.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(true);
    expect(await overlay.getByText('Loading...', { exact: true }).count()).toBe(0);
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openBotEditOverlay');
    });
    await overlay.getByText('Minimum 10-Day Return', { exact: true }).waitFor();
    expect(await page.evaluate(() => window.miningDashboardFixture.savedRules)).toBeUndefined();
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
        const fixture = window.miningDashboardFixture;
        return JsonExt.stringify(fixture.config.biddingRules) === fixture.originalRules;
      }),
    ).toBe(true);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openBotEditOverlay');
    });
    await overlay.getByText('Minimum 10-Day Return', { exact: true }).waitFor();
    await overlay.getByTestId('MiningConfig.minimumTenDayReturn').getByTestId('input-number').fill('100');
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct)).toBe(
      100,
    );
    await page.evaluate(() => {
      const { bot, config } = window.miningDashboardFixture;
      bot.resyncBiddingRules = async () => {
        throw new Error('Synthetic server upload failure');
      };
      config.saveBiddingRules = async () => {
        throw new Error('Synthetic local save failure');
      };
    });
    await overlay.getByRole('button', { name: 'Save', exact: true }).click();
    await overlay.getByText('Failed to save bidding rules. Please try again.').waitFor();
    expect(await page.evaluate(() => window.miningDashboardFixture.savedRules)).toBeUndefined();
    await connectMiningServer();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { Bot } = await browserImport<typeof import('../lib/Bot.ts')>('/src-vue/lib/Bot.ts');
      const { bot } = window.miningDashboardFixture;
      bot.resyncBiddingRules = Bot.prototype.resyncBiddingRules.bind(bot);
    });
    await overlay.getByRole('button', { name: 'Save', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(
      await page.evaluate(() => {
        const { config, calculator } = window.miningDashboardFixture;
        return { target: config.biddingRules.minimumTenDayReturnPct, ceiling: calculator.maximumBidAmount };
      }),
    ).toEqual({ target: 100, ceiling: 1_400_000n });
    await page.evaluate(async () => {
      window.miningDashboardFixture.config.saveBiddingRules = async () => undefined;
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openBotEditOverlay');
    });
    await overlay.getByText('Minimum 10-Day Return', { exact: true }).waitFor();
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct)).toBe(
      100,
    );
    await overlay.getByTestId('MiningConfig.minimumTenDayReturn').getByTestId('input-number').fill('100');
    await overlay.getByRole('button', { name: 'Save', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
        return JsonExt.parse<IBiddingRules>(window.miningDashboardFixture.savedRules!);
      }),
    ).toMatchObject({
      minimumTenDayReturnPct: 100,
      argonCirculationGrowthPctMax: 0,
      argonotPriceChangePctMax: 0,
    });
  });

  it('keeps the latest acknowledged policy when cancelling after a live update', async () => {
    const server = await connectMiningServer();
    await server.publish();
    await page.evaluate(async () => {
      // The SSH download is external; live publication and editor rollback remain real.
      window.miningDashboardFixture.bot.loadServerConfig = async () => undefined;
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openBotEditOverlay');
    });
    const overlay = page.locator('.BotEditOverlay');
    const returnInput = overlay.getByTestId('MiningConfig.minimumTenDayReturn').getByTestId('input-number');
    await returnInput.fill('75');

    const prior = await server.activities.snapshot();
    await server.activities.acceptRules({
      rules: {
        ...prior.biddingRules!,
        minimumTenDayReturnPct: 125,
        argonCirculationGrowthPctMin: 50,
        argonCirculationGrowthPctMax: 50,
      },
      frameId: await page.evaluate(() => window.miningDashboardFixture.bot.state!.currentFrameId),
      minimumBid: 0n,
      maximumBid: 1_400_000n,
      policyPending: false,
    });
    await server.publish();
    await expect
      .poll(() => page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct))
      .toBe(125);
    const projection = page.getByTestId('MiningDashboard.expectedReturn');
    const acknowledgedProjection = await projection.innerText();
    await returnInput.fill('175');
    await overlay.getByTestId('MiningConfig.circulationGrowth').getByTestId('input-number').fill('100');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });

    expect(
      await page.evaluate(() => {
        const { bot, config } = window.miningDashboardFixture;
        return {
          displayedReturn: config.biddingRules.minimumTenDayReturnPct,
          displayedGrowth: config.biddingRules.argonCirculationGrowthPctMin,
          acknowledgedReturn: bot.miningActivities!.biddingRules!.minimumTenDayReturnPct,
          acknowledgedGrowth: bot.miningActivities!.biddingRules!.argonCirculationGrowthPctMin,
        };
      }),
    ).toEqual({ displayedReturn: 125, displayedGrowth: 50, acknowledgedReturn: 125, acknowledgedGrowth: 50 });
    await expect.poll(() => projection.innerText()).toBe(acknowledgedProjection);
    await server.publish();
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct)).toBe(
      125,
    );
  });

  it('edits projections before the return target and saves or cancels them together', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const fixture = window.miningDashboardFixture;
      Object.assign(fixture.calculator.data, {
        microgonsInCirculation: 1_000_000_000n,
        maxPossibleMiningSeatCount: 100,
        micronotsToMineThisSeat: 1_000_000n,
        microgonExchangeRateTo: { USD: 1_000_000n, ARGNOT: 2_000_000n },
      });
      fixture.bot.loadServerConfig = async () => undefined;
      fixture.config.saveBiddingRules = async () => undefined;
      fixture.bot.resyncBiddingRules = async () => {
        fixture.savedRules = JsonExt.stringify(fixture.config.biddingRules);
      };
      emitter.emit('openBotEditOverlay');
    });
    const overlay = page.locator('.BotEditOverlay');
    const target = overlay.getByTestId('MiningConfig.minimumTenDayReturn').getByTestId('input-number');
    const ceiling = overlay.getByTestId('MiningConfig.maximumBid');
    const total = overlay.getByTestId('MiningConfig.totalRevenue');
    await expect.poll(() => target.innerText()).toBe('50');
    expect(
      await overlay
        .locator('section')
        .last()
        .getByRole('heading', { name: 'Minimum 10-Day Return', exact: true })
        .count(),
    ).toBe(1);
    expect(await page.getByRole('button', { name: 'Manage Projections', exact: true }).count()).toBe(0);
    await expect.poll(() => total.innerText()).toBe('₳3.10');
    await expect.poll(() => ceiling.innerText()).toContain('₳1.966');
    await overlay.getByRole('slider', { name: 'Annual Argon circulation growth', exact: true }).press('End');
    await expect.poll(() => total.innerText()).toBe('₳3.29');
    await expect.poll(() => ceiling.innerText()).toContain('₳2.094');
    expect(await target.innerText()).toBe('50');
    await target.fill('100');
    await expect.poll(() => ceiling.innerText()).toContain('₳1.545');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(
      await page.evaluate(() => ({
        minimum: window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct,
        growth: window.miningDashboardFixture.config.biddingRules.argonCirculationGrowthPctMin,
      })),
    ).toEqual({ minimum: 50, growth: 0 });
    expect(await page.evaluate(() => window.miningDashboardFixture.savedRules)).toBeUndefined();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openBotEditOverlay');
    });
    await overlay.getByRole('slider', { name: 'Annual Argon circulation growth', exact: true }).press('End');
    await overlay.getByTestId('MiningConfig.argonotInputMode').click();
    await page.getByRole('option', { name: 'Projected Argonot Price at End of Mining Term', exact: true }).click();
    const price = overlay.getByTestId('MiningConfig.argonotPrice').getByTestId('input-number');
    await price.fill('2.02');
    await expect.poll(() => total.innerText()).toBe('₳3.31');
    await price.fill('0.5');
    await overlay.getByRole('alert').waitFor();
    await target.fill('75');
    expect(await overlay.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(true);
    expect(await total.innerText()).toBe('₳3.31');
    await price.fill('0');
    await expect.poll(() => total.innerText()).toBe('₳1.29');
    expect(await overlay.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(false);
    await overlay.getByRole('button', { name: 'Save', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { JsonExt } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
        return JsonExt.parse<IBiddingRules>(window.miningDashboardFixture.savedRules!);
      }),
    ).toMatchObject({
      minimumTenDayReturnPct: 75,
      argonCirculationGrowthPctMin: 100,
      argonCirculationGrowthPctMax: 100,
      argonotPriceChangePctMin: -100,
      argonotPriceChangePctMax: -100,
    });
  });

  it('keeps both boxes compact and the settings overlay open until the server acknowledges a retry', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { Bot } = await browserImport<typeof import('../lib/Bot.ts')>('/src-vue/lib/Bot.ts');
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { bot, config } = window.miningDashboardFixture;
      bot.state!.winningBids = [
        {
          address: 'synthetic-owned',
          subAccountIndex: 0,
          microgonsPerSeat: 1_000_000n,
          maxMicrogonsPerSeat: 2_000_000n,
          fundedMaxMicrogonsPerSeat: 2_000_000n,
        },
      ];
      config.biddingRules.highBidOverride = { frameId: 120, microgonsPerSeat: 2_000_000n };
      bot.loadServerConfig = async () => undefined;
      bot.resyncBiddingRules = Bot.prototype.resyncBiddingRules.bind(bot);
      config.saveBiddingRules = async () => undefined;
      emitter.emit('openBotEditOverlay');
    });
    const serverActivity = await connectMiningServer({ holdFirst: true, rejectFirst: true });
    const overlay = page.locator('.BotEditOverlay');
    const status = page.getByTestId('MiningDashboard.bidStatus');
    const range = page.getByTestId('MiningDashboard.submittedBid');
    const bid = page.getByRole('button', { name: "Set today's high bid", exact: true });
    const capital = page.getByRole('button', { name: 'Available Capital', exact: true });
    const capitalValue = await page.getByTestId('MiningDashboard.botCapital').innerText();
    await overlay.getByTestId('MiningConfig.circulationGrowth').getByTestId('input-number').fill('25');
    await overlay.getByRole('button', { name: 'Save', exact: true }).click();
    await overlay.getByRole('button', { name: 'Saving...', exact: true }).waitFor();
    expect(await overlay.isVisible()).toBe(true);
    expect(await range.innerText()).toBe('₳1.00 TO ₳2.00');
    expect((await bid.boundingBox())!.height).toBe(72);
    expect((await capital.boundingBox())!.height).toBe(68);
    serverActivity.release();
    await overlay.getByText('Failed to save bidding rules. Please try again.', { exact: true }).waitFor();
    await serverActivity.publish();
    await expect.poll(() => status.innerText()).toBe('Bid Save Failed');
    await overlay.getByRole('button', { name: 'Save', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    await expect.poll(() => status.innerText()).toBe('Updating Bot Settings');
    expect(await page.getByTestId('MiningDashboard.botCapital').innerText()).toBe(capitalValue);
    expect(await range.innerText()).toBe('₳1.00 TO ₳2.00');
    await serverActivity.publish(true);
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    expect((await bid.boundingBox())!.height).toBe(72);
    expect((await capital.boundingBox())!.height).toBe(68);
    expect((await serverActivity.activities.snapshot()).bid?.status).toBe('complete');
  });

  it('shows the active submission range, switches at inclusion, and restores bot limits after failure with no winners', async () => {
    const serverActivity = await connectMiningServer();
    const status = page.getByTestId('MiningDashboard.bidStatus');
    const range = page.getByTestId('MiningDashboard.submittedBid');
    await page.evaluate(() => {
      const { bot, blockWatch } = window.miningDashboardFixture;
      Object.assign(bot.state!, {
        botLastActiveBlockNumber: blockWatch.bestBlockHeader.blockNumber,
        winningBids: [],
        submittedBidRange: null,
        pendingBidRange: { minimum: 1_000_000n, maximum: 5_000_000n },
        maximumBidMicrogonsPerSeat: 9_000_000n,
        isBidInProgress: true,
      });
    });
    let facts = await page.evaluate(() => window.miningDashboardFixture.bot.state!);
    await serverActivity.activities.observeBids({
      facts,
      blockNumber: facts.botLastActiveBlockNumber,
      finalized: false,
    });
    await serverActivity.publish();
    await expect.poll(() => status.innerText()).toBe('Submitting Bids');
    expect(await range.innerText()).toBe('₳1.00 TO ₳5.00');

    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.isBidInProgress = false;
      state.pendingBidRange = undefined;
      state.submittedBidRange = { minimum: 1_000_000n, maximum: 5_000_000n };
      state.lastBid = {
        submittedAtTick: state.currentTick,
        expectedFinalizationTick: state.currentTick + 5,
        isFinalized: false,
        microgonsPerSeat: 1_000_000n,
        seats: 1,
      };
    });
    facts = await page.evaluate(() => window.miningDashboardFixture.bot.state!);
    await serverActivity.activities.observeBids({
      facts,
      blockNumber: facts.botLastActiveBlockNumber,
      finalized: false,
    });
    await serverActivity.publish();
    await expect.poll(() => range.innerText()).toBe('₳1.00 TO ₳5.00');
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    expect(facts.winningBids).toEqual([]);
    expect(facts.lastBid?.isFinalized).toBe(false);

    // A failed replacement must restore the included range, without caching its pending preview.
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.isBidInProgress = true;
      state.pendingBidRange = { minimum: 1_100_000n, maximum: 6_000_000n };
    });
    facts = await page.evaluate(() => window.miningDashboardFixture.bot.state!);
    await serverActivity.activities.observeBids({
      facts,
      blockNumber: facts.botLastActiveBlockNumber,
      finalized: false,
    });
    await serverActivity.publish();
    await expect.poll(() => range.innerText()).toBe('₳1.10 TO ₳6.00');
    await expect.poll(() => status.innerText()).toBe('Submitting Bids');
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.isBidInProgress = false;
      state.pendingBidRange = undefined;
    });
    facts = await page.evaluate(() => window.miningDashboardFixture.bot.state!);
    await serverActivity.activities.observeBids({
      facts,
      blockNumber: facts.botLastActiveBlockNumber,
      finalized: false,
    });
    await serverActivity.publish();
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    expect(await range.innerText()).toBe('₳1.00 TO ₳5.00');

    // The canonical chain removes the commitment; a replacement later fails before inclusion.
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.submittedBidRange = null;
      state.pendingBidRange = { minimum: 1_200_000n, maximum: 6_000_000n };
      state.isBidInProgress = true;
    });
    facts = await page.evaluate(() => window.miningDashboardFixture.bot.state!);
    await serverActivity.activities.observeBids({
      facts,
      blockNumber: facts.botLastActiveBlockNumber,
      finalized: false,
    });
    await serverActivity.publish();
    await expect.poll(() => range.innerText()).toBe('₳1.20 TO ₳6.00');
    await expect.poll(() => status.innerText()).toBe('Submitting Bids');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.isBidInProgress = false;
      window.miningDashboardFixture.bot.state!.pendingBidRange = undefined;
    });
    facts = await page.evaluate(() => window.miningDashboardFixture.bot.state!);
    await serverActivity.activities.observeBids({
      facts,
      blockNumber: facts.botLastActiveBlockNumber,
      finalized: false,
    });
    await serverActivity.publish();
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    expect(await range.innerText()).toBe('₳0.00 TO ₳9.00');
  });

  it('shows published bid progress without a countdown and stays submitting until finalization', async () => {
    const { nextBlockAt, tickMillis } = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { TICK_MILLIS } = await browserImport<typeof import('../lib/Env.ts')>('/src-vue/lib/Env.ts');
      const { bot, blockWatch } = window.miningDashboardFixture;
      bot.state!.botLastActiveBlockNumber = blockWatch.bestBlockHeader.blockNumber;
      return { nextBlockAt: blockWatch.bestBlockHeader.blockTime + TICK_MILLIS, tickMillis: TICK_MILLIS };
    });
    await page.clock.install({ time: new Date(nextBlockAt - 55_000) });
    await page.clock.pauseAt(new Date(nextBlockAt - 55_000));
    const submittedBid = page.getByTestId('MiningDashboard.submittedBid');
    const status = page.getByTestId('MiningDashboard.bidStatus');
    expect(await submittedBid.locator('..').getByText('Your Current Bid Range', { exact: true }).count()).toBe(1);
    const settings = page.locator('.BotEditOverlay');
    await page.evaluate(async () => {
      // The fixed Storybook frame blocks dashboard commands; send the real settings intent directly.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { bot, config } = window.miningDashboardFixture;
      bot.loadServerConfig = async () => undefined;
      bot.resyncBiddingRules = async () => undefined;
      config.saveBiddingRules = async () => undefined;
      emitter.emit('openBotEditOverlay');
    });
    const minimumReturn = settings.getByTestId('MiningConfig.minimumTenDayReturn').getByTestId('input-number');
    await minimumReturn.fill('100');
    expect(await submittedBid.innerText()).toBe('₳0.00 TO ₳1.90');
    await settings.getByRole('button', { name: 'Cancel', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    expect(await submittedBid.innerText()).toBe('₳0.00 TO ₳1.90');

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openBotEditOverlay');
    });
    await minimumReturn.fill('100');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    expect(await submittedBid.innerText()).toBe('₳0.00 TO ₳1.90');
    // A published ceiling change alone does not mean a bid transaction has started.
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 10_000_000n;
    });
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    expect(await submittedBid.innerText()).toBe('₳0.00 TO ₳10.00');
    await page.clock.fastForward(55_000);
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    expect(await submittedBid.innerText()).toBe('₳0.00 TO ₳10.00');

    await page.evaluate(nextBlockAt => {
      const { blockWatch, bot } = window.miningDashboardFixture;
      const previous = blockWatch.bestBlockHeader;
      const header = {
        ...previous,
        blockNumber: previous.blockNumber + 1,
        blockHash: '0xsyntheticBidSubmissionBlock',
        parentHash: previous.blockHash,
        blockTime: nextBlockAt,
        tick: previous.tick + 1,
      };
      blockWatch.latestHeaders.push(header);
      Object.assign(blockWatch, { bestBlockHeader: header });
      blockWatch.events.emit('best-blocks', [header]);
      bot.state!.isBidInProgress = true;
      bot.state!.botLastActiveBlockNumber = header.blockNumber;
    }, nextBlockAt);
    await expect.poll(() => status.innerText()).toBe('Submitting Bids');
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      const block = window.miningDashboardFixture.blockWatch.bestBlockHeader;
      state.isBidInProgress = false;
      state.lastBid = {
        submittedAtTick: block.tick,
        expectedFinalizationTick: block.tick + 5,
        isFinalized: false,
        microgonsPerSeat: 1_200_000n,
        seats: 1,
      };
      state.winningBids = [
        {
          address: '5SyntheticOurBid1',
          subAccountIndex: 0,
          microgonsPerSeat: 1_200_000n,
          fundedMaxMicrogonsPerSeat: 10_000_000n,
        },
      ];
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.20 TO ₳10.00');
    await expect.poll(() => status.innerText()).toBe('Submitting Bids');
    await page.clock.fastForward(2 * tickMillis + 1000);
    expect(await status.innerText()).toBe('Submitting Bids');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.lastBid!.isFinalized = true;
    });
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids = [];
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳0.00 TO ₳10.00');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 12_000_000n;
    });
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { createDeferred } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const { bot, client } = window.miningDashboardFixture;
      bot.state!.isBidInProgress = true;
      client.connectDeferred = createDeferred<void>();
      client.events.emit('ws:disconnected', { source: 'close', code: 1006, reason: 'Synthetic transport loss' });
    });
    await expect.poll(() => submittedBid.innerText()).toBe('Reconnecting');
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    expect(await page.evaluate(() => window.miningDashboardFixture.bot.isReady)).toBe(true);
    await page.evaluate(() => {
      const { bot } = window.miningDashboardFixture;
      bot.state = { ...bot.state! };
    });
    await expect.poll(() => submittedBid.innerText()).toBe('Reconnecting');
    await page.evaluate(() => {
      window.miningDashboardFixture.client.connectDeferred.resolve();
    });
    expect(await submittedBid.innerText()).toBe('Reconnecting');
    expect(await status.innerText()).toBe('Your Current Bid Range');
    await page.evaluate(() => {
      const { bot } = window.miningDashboardFixture;
      bot.state = { ...bot.state!, isBidInProgress: false };
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳0.00 TO ₳12.00');
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 14_000_000n;
    });
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    await page.evaluate(() => {
      const { blockWatch, bot } = window.miningDashboardFixture;
      const previous = blockWatch.bestBlockHeader;
      const header = {
        ...previous,
        blockNumber: previous.blockNumber + 1,
        blockHash: '0xsyntheticBlockedBidBlock',
        parentHash: previous.blockHash,
        blockTime: Date.now(),
        tick: previous.tick + 1,
      };
      blockWatch.latestHeaders.push(header);
      Object.assign(blockWatch, { bestBlockHeader: header });
      blockWatch.events.emit('best-blocks', [header]);
      Object.assign(bot.state!, {
        botLastActiveBlockNumber: header.blockNumber,
        maxSeatsInPlay: 0,
        maxSeatsReductionReason: 'insufficient-argon-balance',
        nextBid: undefined,
      });
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳0.00 TO ₳14.00');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 16_000_000n;
    });
    await expect.poll(() => status.innerText()).toBe('Your Current Bid Range');
    const bidHeight = (await submittedBid.locator('..').boundingBox())!.height;
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.isBiddingOpen = false;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('Auction Closed');
    expect(await status.innerText()).toBe('Your Current Bid Range');
    expect((await submittedBid.locator('..').boundingBox())!.height).toBe(bidHeight);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids = [
        {
          address: '5SyntheticClosedAuctionBid',
          subAccountIndex: 0,
          microgonsPerSeat: 1_200_000n,
          maxMicrogonsPerSeat: 10_000_000n,
          fundedMaxMicrogonsPerSeat: 10_000_000n,
        },
      ];
    });
    await expect.poll(() => submittedBid.innerText()).toBe('Auction Closed');
    await expect.poll(() => page.getByTestId('MiningDashboard.winningBids').innerText()).toBe('1');
    expect(await status.innerText()).toBe('Your Current Bid Range');
    expect((await submittedBid.locator('..').boundingBox())!.height).toBe(bidHeight);
    await page.evaluate(() => {
      document.querySelector('main')!.removeAttribute('inert');
      window.miningDashboardFixture.bot.state!.winningBids[0].fundedMaxMicrogonsPerSeat = undefined;
    });
    await page.getByRole('button', { name: "Set today's high bid", exact: true }).hover();
    await page.clock.runFor(500);
    await expect.poll(() => page.getByRole('tooltip').innerText()).toContain('The auction is closed for this frame.');
    expect(await page.getByRole('tooltip').innerText()).not.toContain('Showing the last-known complete bid range.');
    expect(await submittedBid.innerText()).toBe('Auction Closed');
    expect((await submittedBid.locator('..').boundingBox())!.height).toBe(bidHeight);
  });

  it.each(['ARGN', 'ARGNOT'] as const)(
    'keeps the current range when %s capital arrives until the bot reports a submission',
    async asset => {
      await page.evaluate(() => {
        const { wallets, blockWatch } = window.miningDashboardFixture;
        wallets.isLoaded = false;
        const wallet = wallets.argonWallets.miningBotWallet;
        wallet.balanceHistory = [
          {
            block: { ...blockWatch.bestBlockHeader, isFinalized: false },
            availableMicrogons: wallet.data.availableMicrogons + 1_000_000n,
            reservedMicrogons: wallet.data.reservedMicrogons,
            availableMicronots: wallet.data.availableMicronots + 1_000_000n,
            reservedMicronots: wallet.data.reservedMicronots,
            microgonsAdded: 0n,
            micronotsAdded: 0n,
            extrinsicEvents: [],
            transfers: [],
          },
        ];
      });
      const submittedBid = page.getByTestId('MiningDashboard.submittedBid');
      await expect.poll(() => submittedBid.innerText()).toBe('₳0.00 TO ₳1.90');
      await page.evaluate(() => {
        window.miningDashboardFixture.wallets.isLoaded = true;
      });
      await expect.poll(() => submittedBid.innerText()).toBe('₳0.00 TO ₳1.90');

      await page.evaluate(() => {
        const wallet = window.miningDashboardFixture.wallets.argonWallets.miningBotWallet;
        const balance = wallet.latestBalanceChange!;
        wallet.balanceHistory = [
          {
            ...balance,
            availableMicrogons: balance.availableMicrogons - 10_000n,
            reservedMicrogons: balance.reservedMicrogons + 10_000n,
            availableMicronots: balance.availableMicronots - 10_000n,
            reservedMicronots: balance.reservedMicronots + 10_000n,
          },
        ];
      });
      expect(await submittedBid.innerText()).toBe('₳0.00 TO ₳1.90');
      await page.evaluate(() => {
        const wallet = window.miningDashboardFixture.wallets.argonWallets.miningBotWallet;
        const balance = wallet.latestBalanceChange!;
        wallet.balanceHistory = [
          {
            ...balance,
            availableMicrogons: balance.availableMicrogons - 10_000n,
            availableMicronots: balance.availableMicronots - 10_000n,
          },
        ];
      });
      expect(await submittedBid.innerText()).toBe('₳0.00 TO ₳1.90');

      await page.evaluate(() => {
        window.miningDashboardFixture.bot.state!.winningBids = [
          {
            address: '5SyntheticOwnedBid',
            subAccountIndex: 0,
            microgonsPerSeat: 1_000_000n,
            fundedMaxMicrogonsPerSeat: 2_000_000n,
          },
        ];
      });
      await expect.poll(() => submittedBid.innerText()).toBe('₳1.00 TO ₳2.00');
      // Publish a non-finalized current balance through the real wallet's publication setter.
      await page.evaluate(asset => {
        const wallet = window.miningDashboardFixture.wallets.argonWallets.miningBotWallet;
        const balance = wallet.latestBalanceChange!;
        wallet.balanceHistory = [
          {
            ...balance,
            transfers: [
              {
                to: wallet.address,
                from: '5SyntheticFunding',
                transferType: 'transfer',
                currency: asset === 'ARGN' ? 'argon' : 'argonot',
                isInternal: true,
                isInbound: true,
                amount: 10_000_000n,
                extrinsicIndex: 0,
              },
            ],
            availableMicrogons: balance.availableMicrogons + (asset === 'ARGN' ? 10_000_000n : 0n),
            availableMicronots: balance.availableMicronots + (asset === 'ARGNOT' ? 10_000_000n : 0n),
          },
        ];
      }, asset);
      await expect.poll(() => page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
      expect(await submittedBid.innerText()).toBe('₳1.00 TO ₳2.00');
      await page.evaluate(() => {
        window.miningDashboardFixture.bot.state!.isBidInProgress = true;
      });
      await expect.poll(() => page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Submitting Bids');
      expect(await submittedBid.innerText()).toBe('₳1.00 TO ₳2.00');
    },
  );

  it('retries failed second-leg preparation without remounting or resubmitting finalized capital', async () => {
    const db = await createTestDb();
    const server = await connectMiningServer();
    await page.exposeFunction('miningCapitalSql', async (payload: string) => {
      const { method, query, values } = JsonExt.parse<{
        method: 'execute' | 'select';
        query: string;
        values?: unknown[];
      }>(payload);
      return JsonExt.stringify(method === 'execute' ? await db.execute(query, values) : await db.select(query, values));
    });
    await page.exposeFunction('miningCapitalRpc', async (payload: string) => {
      const { notice, expectedRevision } = JsonExt.parse<IMiningCapitalRequest>(payload);
      return JsonExt.stringify(await server.activities.notifyCapital(notice, expectedRevision));
    });
    try {
      await page.evaluate(async () => {
        // SQLite IPC, signing/chain transport and finalized receipt lookup are the external boundaries.
        // MoveCapital, its operations, tracker, tables, notifications and mounted UI remain real.
        document.querySelector('main')!.removeAttribute('inert');
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { JsonExt, MoveFrom, MoveTo, TransactionEvents } =
          await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
        const { Db } = await browserImport<typeof import('../lib/Db.ts')>('/src-vue/lib/Db.ts');
        const { default: PluginSql } = await browserImport<typeof import('@tauri-apps/plugin-sql')>(
          '/node_modules/@tauri-apps/plugin-sql/dist-js/index.js',
        );
        const { WalletKeys } = await browserImport<typeof import('../lib/WalletKeys.ts')>('/src-vue/lib/WalletKeys.ts');
        const { MoveCapital } =
          await browserImport<typeof import('../lib/MoveCapital.ts')>('/src-vue/lib/MoveCapital.ts');
        const { TransactionTracker } = await browserImport<typeof import('../lib/TransactionTracker.ts')>(
          '/src-vue/lib/TransactionTracker.ts',
        );
        const { ExtrinsicType } = await browserImport<typeof import('../lib/db/TransactionsTable.ts')>(
          '/src-vue/lib/db/TransactionsTable.ts',
        );
        const { SubmittableResult } = await browserImport<typeof import('@polkadot/api/submittable/Result')>(
          '/node_modules/@polkadot/api/submittable/Result.js',
        );
        const { getOfflineRegistry } = await browserImport<typeof import('@argonprotocol/mainchain')>(
          '/@id/@argonprotocol/mainchain',
        );
        const { getMoveCapital } =
          await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
        const { getMainchainClient } =
          await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
        const { default: basicEmitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
          '/src-vue/emitters/basicEmitter.ts',
        );
        window.miningDashboardFixture.openCapital = () => basicEmitter.emit('openMiningCapitalOverlay');
        const db = new Db(new PluginSql('sqlite:r19-capital-retry'), false);
        db.execute = async (query, values) =>
          JsonExt.parse(await window.miningCapitalSql(JsonExt.stringify({ method: 'execute', query, values })));
        db.select = async <T>(query: string, values?: unknown[]) =>
          JsonExt.parse<T>(await window.miningCapitalSql(JsonExt.stringify({ method: 'select', query, values })));

        const { wallets, seats, bot, client: botClient, blockWatch } = window.miningDashboardFixture;
        const keys = WalletKeys.fromMnemonic('test test test test test test test test test test test junk');
        Object.assign(wallets.defaultArgonWallet, {
          address: keys.defaultArgonAddress,
          availableMicrogons: 1_000_000_000n,
          availableMicronots: 100_010_000n,
        });
        Object.assign(wallets.miningBotWallet, {
          address: keys.miningBotAddress,
          availableMicrogons: 100_000_000n,
          reservedMicrogons: 0n,
          availableMicronots: 10_000n,
          reservedMicronots: 0n,
        });
        seats.allWinningBids = [];
        const snapshot = await blockWatch.getLatestFinalizedSnapshot();
        blockWatch.getApi = async () => snapshot.api as unknown as Awaited<ReturnType<BlockWatch['getApi']>>;
        const block = { ...snapshot.block, blockTime: new Date(snapshot.block.blockTime) };
        const operation: IAllocationChange = {
          id: 'synthetic-capital-retry',
          miningActivityRevision: 0,
          targetMicrogons: 100_000_000n,
          targetMicronots: 50_010_000n,
          legIndex: 0,
          wallets: { sourceAddress: keys.defaultArgonAddress, allocatedAddress: keys.miningBotAddress },
          legs: [
            { moveFrom: MoveFrom.MiningBot, moveTo: MoveTo.DefaultArgon, assetsToMove: { ARGN: 20_000_000n } },
            { moveFrom: MoveFrom.DefaultArgon, moveTo: MoveTo.MiningBot, assetsToMove: { ARGNOT: 50_000_000n } },
          ],
        };
        const first = await db.transactionsTable.insert({
          extrinsicHash: `0x${'01'.repeat(32)}`,
          extrinsicMethodJson: {},
          metadataJson: { ...operation.legs[0], allocationChange: operation },
          extrinsicType: ExtrinsicType.Transfer,
          accountAddress: keys.miningBotAddress,
          submittedAtBlockHeight: block.blockNumber,
          submittedAtTime: block.blockTime,
          txNonce: 0,
        });
        await db.transactionsTable.recordInBlock(first, {
          ...block,
          tip: 0n,
          feePlusTip: 1n,
          extrinsicIndex: 0,
          transactionEvents: [],
        });
        await db.transactionsTable.markFinalized(first, block);

        const registry = getOfflineRegistry();
        const chain = { registry } as unknown as Awaited<ReturnType<typeof getMainchainClient>>;
        (getMainchainClient as Mock).mockResolvedValue(chain);
        const secondHash = `0x${'02'.repeat(32)}`;
        const finalizedHash = registry.createType('Hash', `0x${'03'.repeat(32)}`);
        const finalizedNumber = blockWatch.bestBlockHeader.blockNumber + 1;
        let publishResult: ((result: import('@polkadot/types/types').ISubmittableResult) => void) | undefined;
        const signed = {
          hash: { toHex: () => secondHash },
          method: { toHuman: () => ({}) },
          nonce: { toNumber: () => 0 },
          era: registry.createType('ExtrinsicEra', 0),
          send: async (callback: typeof publishResult) => {
            publishResult = callback;
            return () => undefined;
          },
        };
        const transfer = () => ({
          paymentInfo: async () => {
            if (window.miningCapitalRetryFixture.failPreparation) throw new Error('Synthetic fee service unavailable');
            return { partialFee: { toBigInt: () => 1n } };
          },
          signAsync: async () => signed,
        });
        Object.assign(chain, {
          consts: { system: { blockHashCount: 256 } },
          tx: Object.assign((tx: unknown) => tx, {
            balances: { transferAllowDeath: transfer },
            ownership: { transferAllowDeath: transfer },
          }),
          query: { system: { account: async () => ({ data: { free: 1_000_000_000n } }) } },
          derive: { tx: { signingInfo: async () => ({ nonce: 0, mortalLength: 64 }) } },
          rpc: {
            system: { accountNextIndex: async () => ({ toNumber: () => 0 }) },
            chain: { getHeader: async () => ({ number: { toNumber: () => blockWatch.bestBlockHeader.blockNumber } }) },
            author: { pendingExtrinsics: async () => [signed] },
          },
        });
        TransactionEvents.findByExtrinsicHashInBlock = async () => ({
          blockNumber: finalizedNumber,
          blockHash: finalizedHash.toHex(),
          blockTime: block.blockTime.getTime() + 6_000,
          fee: 1n,
          tip: 0n,
          extrinsicEvents: [],
          extrinsicIndex: 0,
        });
        const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
        const capital = new MoveCapital(keys, tracker, async () => undefined);
        const publishedCapital = getMoveCapital();
        // Retain the store's reactive container so its already-mounted consumers stay subscribed.
        Object.assign(publishedCapital.data, capital.data);
        capital.data = publishedCapital.data;
        Object.assign(publishedCapital, {
          events: capital.events,
          readAllocation: capital.readAllocation.bind(capital),
          getMiningCapitalRequest: capital.getMiningCapitalRequest.bind(capital),
          retryAllocationChange: capital.retryAllocationChange?.bind(capital),
        });
        const fetch: (...args: Parameters<typeof botClient.fetch>) => ReturnType<typeof botClient.fetch> =
          botClient.fetch.bind(botClient);
        botClient.fetch = (async (...request: Parameters<typeof fetch>) => {
          if (request[0] === '/mining-capital-change')
            return JsonExt.parse(await window.miningCapitalRpc(JsonExt.stringify(request[1])));
          return await fetch(...request);
        }) as typeof botClient.fetch;
        window.miningCapitalRetryFixture = {
          capital,
          tracker,
          failPreparation: true,
          finalize: () => {
            wallets.miningBotWallet.availableMicronots = 50_010_000n;
            publishResult!(
              new SubmittableResult({
                status: registry.createType('ExtrinsicStatus', { Finalized: finalizedHash }),
                txHash: registry.createType('Hash', secondHash),
                txIndex: 0,
                blockNumber: registry.createType('BlockNumber', finalizedNumber),
              }),
            );
          },
        };
        await capital.readAllocation({
          sourceWallet: wallets.defaultArgonWallet,
          allocatedWallet: wallets.miningBotWallet,
        });
        await capital.load();
        await capital.data.latestAllocationChange!.waitForPostProcessing.catch(() => undefined);
        await bot.notifyCapitalChange();
      });
      await server.activities.observeCapital({
        allocationId: 'synthetic-capital-retry',
        hash: `0x${'01'.repeat(32)}`,
        legIndex: 0,
        checkedThroughBlock: 24_004,
        applied: true,
      });
      await server.publish();
      const status = page.getByTestId('MiningDashboard.capitalStatus');
      await expect.poll(() => status.innerText()).toBe('Capital Change Failed');
      expect(await page.getByTestId('MiningDashboard.botCapital').innerText()).toContain('100.00 ARGN');
      expect(await db.transactionsTable.fetchAll()).toMatchObject([{ isFinalized: true }]);
      await page.evaluate(() => window.miningDashboardFixture.openCapital!());
      const overlay = page.getByTestId('MiningCapitalOverlay');
      await expect.poll(() => overlay.innerText()).toContain('Synthetic fee service unavailable');
      const retry = overlay.getByRole('button', { name: 'Retry transfer', exact: true });
      await retry.click();
      await expect.poll(() => retry.isDisabled()).toBe(false);
      expect(await db.transactionsTable.fetchAll()).toHaveLength(1);
      await page.evaluate(() => (window.miningCapitalRetryFixture.failPreparation = false));
      await retry.click();
      await expect.poll(() => status.innerText()).toBe('Updating Capital');
      await expect.poll(async () => (await db.transactionsTable.fetchAll()).length).toBe(2);
      const rows = (await db.transactionsTable.fetchAll()).sort((a, b) => a.id - b.id);
      expect(rows[0].isFinalized).toBe(true);
      await expect
        .poll(async () => (await db.transactionsTable.fetchAll()).find(row => row.id === rows[0].id)?.followOnTxId)
        .toBe(rows[1].id);
      expect(rows[1].metadataJson.allocationChange).toMatchObject({ id: 'synthetic-capital-retry', legIndex: 1 });
      const close = overlay.getByRole('button', { name: 'Close', exact: true });
      await expect.poll(() => close.isEnabled()).toBe(true);
      await close.click();
      await overlay.waitFor({ state: 'hidden' });
      await page.evaluate(() => window.miningDashboardFixture.openCapital!());
      await overlay.waitFor();
      await page.keyboard.press('Escape');
      await overlay.waitFor({ state: 'hidden' });
      expect(await db.transactionsTable.fetchAll()).toHaveLength(2);
      await page.evaluate(() => window.miningCapitalRetryFixture.finalize());
      await expect
        .poll(async () => (await db.transactionsTable.fetchAll()).find(row => row.id === rows[1].id)?.isFinalized)
        .toBe(true);
      await expect
        .poll(() => page.evaluate(() => window.miningCapitalRetryFixture.capital.data.pendingAllocationChange?.tx.id))
        .toBeUndefined();
      await server.activities.observeCapital({
        allocationId: 'synthetic-capital-retry',
        hash: rows[1].extrinsicHash,
        legIndex: 1,
        checkedThroughBlock: 24_005,
        applied: true,
      });
      await server.publish();
      expect((await server.activities.snapshot()).capital?.status).toBe('complete');
      // Normal funding feedback resumes; this small allocation cannot fund the story's full mining goal.
      await expect.poll(() => status.innerText()).toBe('More ARGNOT Needed');
      await page.evaluate(() => window.miningDashboardFixture.openCapital!());
      await overlay.getByText('Your mining capital change is complete.', { exact: true }).waitFor();
      expect(await db.transactionsTable.fetchAll()).toHaveLength(2);
      expect(await page.getByTestId('MiningDashboard.botCapital').innerText()).toContain('100.00 ARGN');
    } finally {
      await page.evaluate(() => window.miningCapitalRetryFixture?.tracker.shutdown());
      await db.close();
    }
  });

  it('keeps both values and heights visible with independent bid feedback during capital preparation, failure, retry, and completion', async () => {
    await page.evaluate(() => {
      // Exercise reported blockers when the server has no current auction estimate.
      window.miningDashboardFixture.bot.state!.auctionSnapshot = undefined;
    });
    await page.setViewportSize({ width: 1100, height: 900 });
    const amount = page.getByTestId('MiningDashboard.submittedBid');
    const bidStatus = page.getByTestId('MiningDashboard.bidStatus');
    const bidButton = page.getByRole('button', { name: "Set today's high bid", exact: true });
    const capitalAmount = page.getByTestId('MiningDashboard.botCapital');
    const capitalStatus = page.getByTestId('MiningDashboard.capitalStatus');
    const capitalButton = page.getByRole('button', { name: 'Available Capital', exact: true });
    const bidHeight = (await bidButton.boundingBox())!.height;
    const capitalHeight = (await capitalButton.boundingBox())!.height;
    const capitalValue = await capitalAmount.innerText();
    await expect.poll(() => capitalStatus.innerText()).toBe('Available Capital');

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { bot, config } = window.miningDashboardFixture;
      Object.assign(config.miningGoals, { type: 'Min', count: 20, percent: 0 });
      bot.state!.maxSeatsReductionReason = 'insufficient-argon-balance';
      bot.state!.winningBids = [
        {
          address: '5SyntheticOwnedBid',
          subAccountIndex: 0,
          microgonsPerSeat: 1_000_000n,
          fundedMaxMicrogonsPerSeat: 2_000_000n,
        },
      ];
      bot.state!.isBidInProgress = true;
      bot.state!.pendingBidIncreaseMaxMicrogonsPerSeat = 3_000_000n;
      getMoveCapital().data.isPreparingAllocation = true;
    });
    await publishPendingCapitalTransfer({
      id: 'synthetic-mining-funding',
      legs: [{ moveFrom: MoveFrom.DefaultArgon, moveTo: MoveTo.MiningBot, assetsToMove: { ARGN: 100_000_000n } }],
    });
    await expect.poll(() => capitalStatus.innerText()).toBe('Updating Capital');
    await expect.poll(() => bidStatus.innerText()).toBe('Increasing High Bid By ₳1.00');
    expect(await amount.innerText()).toBe('₳1.00 TO ₳2.00');
    expect(await capitalAmount.innerText()).toBe(capitalValue);
    expect((await capitalButton.boundingBox())!.height).toBe(capitalHeight);
    expect((await bidButton.boundingBox())!.height).toBe(bidHeight);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      getMoveCapital().data.isPreparingAllocation = false;
    });
    await expect.poll(() => capitalStatus.innerText()).toBe('Updating Capital');
    expect(await bidStatus.innerText()).toBe('Increasing High Bid By ₳1.00');
    expect(await amount.innerText()).toBe('₳1.00 TO ₳2.00');
    expect(await capitalAmount.innerText()).toBe(capitalValue);
    expect((await capitalButton.boundingBox())!.height).toBe(capitalHeight);
    expect((await bidButton.boundingBox())!.height).toBe(bidHeight);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const capital = getMoveCapital();
      capital.data.allocationError = 'Synthetic funding transfer failed';
      capital.data.pendingAllocationChange = undefined;
    });
    await expect.poll(() => capitalStatus.innerText()).toBe('More ARGN Needed');
    expect(await bidStatus.innerText()).toBe('Increasing High Bid By ₳1.00');
    expect(await amount.innerText()).toBe('₳1.00 TO ₳2.00');
    expect(await capitalAmount.innerText()).toBe(capitalValue);
    expect((await capitalButton.boundingBox())!.height).toBe(capitalHeight);
    expect((await bidButton.boundingBox())!.height).toBe(bidHeight);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const capital = getMoveCapital();
      capital.data.allocationError = undefined;
      capital.data.pendingAllocationChange = capital.data.latestAllocationChange;
    });
    await expect.poll(() => capitalStatus.innerText()).toBe('Updating Capital');
    expect(await bidStatus.innerText()).toBe('Increasing High Bid By ₳1.00');
    expect(await capitalAmount.innerText()).toBe(capitalValue);
    expect((await capitalButton.boundingBox())!.height).toBe(capitalHeight);
    expect((await bidButton.boundingBox())!.height).toBe(bidHeight);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      getMoveCapital().data.pendingAllocationChange = undefined;
    });
    await expect.poll(() => capitalStatus.innerText()).toBe('More ARGN Needed');
    expect(await bidStatus.innerText()).toBe('Increasing High Bid By ₳1.00');
    expect(await amount.innerText()).toBe('₳1.00 TO ₳2.00');
    expect(await capitalAmount.innerText()).toBe(capitalValue);
    expect((await capitalButton.boundingBox())!.height).toBe(capitalHeight);
    expect((await bidButton.boundingBox())!.height).toBe(bidHeight);

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = 'insufficient-argonot-balance';
    });
    await expect.poll(() => capitalStatus.innerText()).toBe('More ARGNOT Needed');
    expect(await bidStatus.innerText()).toBe('Increasing High Bid By ₳1.00');
    expect(await amount.innerText()).toBe('₳1.00 TO ₳2.00');
    expect(await capitalAmount.innerText()).toBe(capitalValue);
    expect((await capitalButton.boundingBox())!.height).toBe(capitalHeight);
    expect((await bidButton.boundingBox())!.height).toBe(bidHeight);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maxSeatsReductionReason = undefined;
    });
    await expect.poll(() => capitalStatus.innerText()).toBe('Available Capital');
    expect(await bidStatus.innerText()).toBe('Increasing High Bid By ₳1.00');
    expect(await amount.innerText()).toBe('₳1.00 TO ₳2.00');
    expect(await capitalAmount.innerText()).toBe(capitalValue);
    expect((await capitalButton.boundingBox())!.height).toBe(capitalHeight);
    expect((await bidButton.boundingBox())!.height).toBe(bidHeight);
  });

  it('steps capital using today’s high bid and suggests the upper estimate in the current bid range', async () => {
    await page.evaluate(async () => {
      // Keep the frame owner plain and exercise its real publication method, as in production.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { MiningFrames, createTypedEventEmitter } =
        await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const { getMiningFrames } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const frames = getMiningFrames();
      frames.events = createTypedEventEmitter();
      frames.onFrameId = MiningFrames.prototype.onFrameId.bind(frames);
      document.querySelector('main')!.removeAttribute('inert');
      document.querySelector('[data-testid="MiningHighBidOverlay"]')!.removeAttribute('inert');
      const { bot, config, calculator, wallets, seats } = window.miningDashboardFixture;
      calculator.data.estimatedTransactionFee = 100_000n;
      config.biddingRules.lowBidOverride = { frameId: 120, microgonsPerSeat: 1_200_000n };
      bot.state!.submittedBidRange = { minimum: 1_200_000n, maximum: 2_001_000n };
      bot.state!.maximumBidMicrogonsPerSeat = 2_001_000n;
      bot.state!.auctionSnapshot = {
        frameId: 120,
        blockNumber: 24_004,
        seatCount: 3,
        seatGoal: 3,
        bidIncrement: 1_000n,
        minimumBid: 1_200_000n,
        micronotsPerSeat: 10_000n,
        availableMinerCount: 3,
        paidBids: [],
        fundedMicrogons: 0n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [2_000_000n, 900_000n, 500_000n],
        isBiddingOpen: true,
      };
      seats.allWinningBids = [];
      Object.assign(wallets.miningBotWallet, {
        availableMicrogons: 2_610_000n,
        availableMicronots: 20_000n,
        reservedMicrogons: 0n,
        reservedMicronots: 0n,
      });
      Object.assign(wallets.defaultArgonWallet, { availableMicrogons: 20_000_000n, availableMicronots: 100_000n });
    });
    await page.getByTestId('MiningHighBidOverlay').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: "Set today's high bid", exact: true }).click();
    await expect.poll(() => page.getByTestId('MiningHighBid.seats').innerText()).toBe('2–3');
    await page.getByTestId('MiningHighBidOverlay').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Available Capital', exact: true }).click();
    const overlay = page.getByTestId('MiningCapitalOverlay');
    const argon = overlay.getByTestId('MiningCapitalForm.argonSection');
    const argonot = overlay.getByTestId('MiningCapitalForm.argonotSection');
    const estimatedSeats = overlay.locator('p > strong');
    const argonAmount = argon.getByTestId('input-number');
    const argonotAmount = argonot.getByTestId('input-number');
    const argonSupport = argon.getByTestId('MiningCapitalOverlay.argonTarget').getByTestId('input-number-trailing');
    const argonotSupport = argonot
      .getByTestId('MiningCapitalOverlay.argonotTarget')
      .getByTestId('input-number-trailing');
    await expect.poll(() => argonAmount.innerText()).toBe('2.61');
    await expect.poll(() => estimatedSeats.innerText()).toBe('3');
    await expect.poll(() => argonSupport.innerText()).toBe('Supports 2 Seats');
    await expect.poll(() => argonotSupport.innerText()).toBe('Supports 2 Seats');
    expect(await overlay.getByRole('button', { name: /^(Min|Wallet Max)$/ }).count()).toBe(0);
    expect(await argonotAmount.innerText()).toBe('0.02');
    await argonotAmount.fill('0.01');
    await argonotAmount.press('Tab');
    expect(await estimatedSeats.innerText()).toBe('3');
    await overlay.getByRole('button', { name: 'High Bid settings', exact: true }).click();
    await expect.poll(() => overlay.isVisible()).toBe(false);
    const bidOverlay = page.getByTestId('MiningHighBidOverlay');
    await expect.poll(() => bidOverlay.isVisible()).toBe(true);
    await expect.poll(() => bidOverlay.getByTestId('MiningHighBid.seats').innerText()).toBe('2–3');
    await bidOverlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Available Capital', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('2.61');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.02');
    await page.evaluate(async () => {
      // The bot remains Ready during a transport loss; a connection alone is not a fresh auction publication.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { createDeferred } = await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const { client } = window.miningDashboardFixture;
      client.connectDeferred = createDeferred<void>();
      client.events.emit('ws:disconnected', { source: 'close', code: 1006, reason: 'Synthetic transport loss' });
    });
    await expect.poll(() => argon.getByRole('button', { name: 'Suggested', exact: true }).isDisabled()).toBe(true);
    await expect.poll(() => estimatedSeats.innerText()).toBe('--');
    await expect.poll(() => argonSupport.innerText()).toBe('Supports -- Seats');
    await expect.poll(() => argonotSupport.innerText()).toBe('Supports -- Seats');
    expect(await argonotAmount.innerText()).toBe('0.02');
    await argonAmount.fill('6.313');
    await argonAmount.press('Tab');
    expect(await argonotAmount.innerText()).toBe('0.02');
    await page.evaluate(() => window.miningDashboardFixture.client.connectDeferred.resolve());
    expect(await argon.getByRole('button', { name: 'Suggested', exact: true }).isDisabled()).toBe(true);
    await page.evaluate(() => {
      const { bot } = window.miningDashboardFixture;
      bot.state = { ...bot.state! };
    });
    await expect.poll(() => argon.getByRole('button', { name: 'Suggested', exact: true }).isEnabled()).toBe(true);
    await expect.poll(() => estimatedSeats.innerText()).toBe('3');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.03');
    await argon.getByRole('button', { name: '- Seat', exact: true }).click();
    await expect.poll(() => argonotAmount.innerText()).toBe('0.03');
    await expect.poll(() => estimatedSeats.innerText()).toBe('3');
    await argon.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('6.31');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.03');
    // Formatting and an unchanged focus/blur must retain the exact amount funding the third seat.
    await argonAmount.focus();
    await argonAmount.press('Tab');
    expect(await argonSupport.innerText()).toBe('Supports 3 Seats');
    expect(await argon.getByRole('button', { name: '+ Seat', exact: true }).isDisabled()).toBe(true);
    await expect.poll(() => estimatedSeats.innerText()).toBe('3');
    await argon.getByRole('button', { name: '- Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('2.61');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.03');
    await argonAmount.fill('2.7');
    await argon.getByRole('button', { name: '- Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('2.61');
    await argonAmount.fill('2.7');
    await argon.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('6.31');
    await argonot.getByRole('button', { name: '- Seat', exact: true }).click();
    await expect.poll(() => argonotAmount.innerText()).toBe('0.02');
    await expect.poll(() => estimatedSeats.innerText()).toBe('3');
    const argonotRequirement = overlay.getByTestId('MiningCapitalForm.argonotRequirement');
    const capitalNotice = overlay.getByTestId('MiningCapitalForm.capitalNotice');
    expect(await argonotRequirement.innerText()).toContain(
      "There's only enough ARGNOT to fund 2 of 3 seats. Add more below.",
    );
    expect(await capitalNotice.count()).toBe(1);
    const noticeBounds = (await capitalNotice.boundingBox())!;
    const argonBounds = (await argon.boundingBox())!;
    expect(noticeBounds.y + noticeBounds.height).toBeLessThanOrEqual(argonBounds.y);
    expect(await argonSupport.innerText()).toBe('Supports 3 Seats');
    expect(await argonotSupport.innerText()).toBe('Supports 2 Seats');
    await argonotAmount.fill('0.025');
    await argonotAmount.press('Tab');
    await expect
      .poll(() => argonotRequirement.innerText())
      .toContain("There's only enough ARGNOT to fund 2 of 3 seats. Add more below.");
    await argonot.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => argonotAmount.innerText()).toBe('0.03');
    await expect.poll(() => estimatedSeats.innerText()).toBe('3');
    await argon.getByRole('button', { name: '- Seat', exact: true }).click();
    await expect.poll(() => estimatedSeats.innerText()).toBe('3');
    expect(await argonSupport.innerText()).toBe('Supports 2 Seats');
    expect(await argonotSupport.innerText()).toBe('Supports 3 Seats');
    await argon.getByRole('button', { name: 'Suggested', exact: true }).click();
    await argonot.getByRole('button', { name: '- Seat', exact: true }).click();
    await argonot.getByRole('button', { name: 'Suggested', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('6.31');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.03');
    expect(await overlay.getByTestId('MiningCapitalForm.argonotRequirement').count()).toBe(0);
    await argonot.getByRole('button', { name: '- Seat', exact: true }).click();
    await argonot.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => argonotAmount.innerText()).toBe('0.03');
    await expect.poll(() => argonotRequirement.count()).toBe(0);
    expect(await capitalNotice.count()).toBe(0);
    await page.evaluate(async () => {
      // The local chain learns of the next frame before the still-connected bot publishes its new snapshot.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMiningFrames } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const frames = getMiningFrames();
      frames.currentFrameId = 121;
      frames.events.emit('on-frame', { frameId: 121, blockNumber: 24_005, blockHash: `0x${'07'.repeat(32)}` });
    });
    await expect.poll(() => argon.getByRole('button', { name: 'Suggested', exact: true }).isDisabled()).toBe(true);
    expect(await argonAmount.innerText()).toBe('6.31');
    expect(await argonotAmount.innerText()).toBe('0.03');
    await page.evaluate(() => {
      const { bot } = window.miningDashboardFixture;
      bot.state = {
        ...bot.state!,
        currentFrameId: 121,
        submittedBidRange: { minimum: 0n, maximum: 2_001_000n },
        auctionSnapshot: { ...bot.state!.auctionSnapshot!, frameId: 121, blockNumber: 24_005, minimumBid: 0n },
      };
    });
    await expect.poll(() => argon.getByRole('button', { name: 'Suggested', exact: true }).isEnabled()).toBe(true);
    expect(await argonAmount.innerText()).toBe('6.31');
    expect(await argonotAmount.innerText()).toBe('0.03');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.auctionSnapshot!.rivalMaximums[0] = 2_500_000n;
    });
    await expect.poll(() => estimatedSeats.innerText()).toBe('2');
    await expect.poll(() => argonSupport.innerText()).toBe('Supports 2 Seats');
    // + Seat preserves the manual ARGNOT allocation when the estimate changes.
    await expect.poll(() => argonotSupport.innerText()).toBe('Supports 3 Seats');
    await argonotAmount.fill('0.01');
    await argonotAmount.press('Tab');
    await expect.poll(() => argonotSupport.innerText()).toBe('Supports 1 Seat');
    expect(await argonSupport.innerText()).toBe('Supports 2 Seats');
    expect(await argonotRequirement.innerText()).toContain(
      "There's only enough ARGNOT to fund 1 of 2 seats. Add more below.",
    );
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.auctionSnapshot!.rivalMaximums = [2_500_000n, 2_400_000n, 2_300_000n];
    });
    await expect.poll(() => estimatedSeats.innerText()).toBe('0');
    await expect.poll(() => argonSupport.innerText()).toBe('Supports 2 Seats');
    await expect.poll(() => argonotSupport.innerText()).toBe('Supports 1 Seat');
    expect(await capitalNotice.count()).toBe(0);
    for (const { counter, amount } of [
      { counter: argonSupport, amount: argonAmount },
      { counter: argonotSupport, amount: argonotAmount },
    ]) {
      const bounds = await counter.boundingBox();
      expect(bounds).not.toBeNull();
      await page.mouse.click(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height / 2);
      expect(await amount.evaluate(element => document.activeElement === element)).toBe(true);
    }
  });

  it('preserves opening capital and only increases automatic collateral after an ARGN edit', async () => {
    await page.evaluate(async () => {
      // Enter through the production event because the fixed portfolio preview blocks commands.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: basicEmitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { bot, calculator, wallets, seats } = window.miningDashboardFixture;
      calculator.data.estimatedTransactionFee = 100_000n;
      bot.state!.submittedBidRange = { minimum: 0n, maximum: 600_000n };
      bot.state!.maximumBidMicrogonsPerSeat = 600_000n;
      bot.state!.currentAuctionMicronotsPerSeat = 10_000n;
      bot.state!.winningBids = [];
      bot.state!.auctionSnapshot = undefined;
      seats.allWinningBids = [];
      Object.assign(wallets.miningBotWallet, {
        availableMicrogons: 611_000n,
        reservedMicrogons: 0n,
        availableMicronots: 70_000n,
        reservedMicronots: 30_000n,
      });
      Object.assign(wallets.defaultArgonWallet, { availableMicrogons: 3_000_000n, availableMicronots: 100_000n });
      window.miningDashboardFixture.openCapital = () => basicEmitter.emit('openMiningCapitalOverlay');
      window.miningDashboardFixture.openCapital();
    });
    const overlay = page.getByTestId('MiningCapitalOverlay');
    const argon = overlay.getByTestId('MiningCapitalForm.argonSection');
    const argonot = overlay.getByTestId('MiningCapitalForm.argonotSection');
    const argonAmount = argon.getByTestId('input-number');
    const argonotAmount = argonot.getByTestId('input-number');
    const description = overlay.locator('p > strong').locator('..');
    await expect.poll(() => argonAmount.innerText()).toBe('0.61');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.10');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.auctionSnapshot = {
        frameId: 120,
        blockNumber: 24_004,
        seatCount: 3,
        seatGoal: 3,
        bidIncrement: 1_000n,
        minimumBid: 0n,
        micronotsPerSeat: 10_000n,
        availableMinerCount: 3,
        paidBids: [],
        fundedMicrogons: 0n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [2_000_000n, 900_000n, 500_000n],
        isBiddingOpen: true,
      };
    });
    await expect.poll(() => argon.getByTestId('input-number-trailing').innerText()).toBe('Supports 1 Seat');
    expect(await argonotAmount.innerText()).toBe('0.10');
    expect(await description.innerText()).toContain('allow you to win up to 1 seat.');
    await argonAmount.focus();
    await argonAmount.press('Tab');
    expect(await argonotAmount.innerText()).toBe('0.10');
    expect(await argon.getByTestId('input-number-trailing').innerText()).toBe('Supports 1 Seat');
    await argon.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('2.01');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.10');
    expect(await description.innerText()).toContain('allow you to win up to 1 seat.');
    await argon.getByRole('button', { name: '- Seat', exact: true }).click();
    expect(await argonotAmount.innerText()).toBe('0.10');
    await argon.getByRole('button', { name: 'Suggested', exact: true }).click();
    expect(await argonotAmount.innerText()).toBe('0.10');
    const slider = argon.getByRole('slider', { name: 'ARGN bidding capital', exact: true });
    await slider.press('End');
    expect(await argonotAmount.innerText()).toBe('0.10');
    await slider.press('Home');
    expect(await argonotAmount.innerText()).toBe('0.10');
    await argonAmount.fill('2.012');
    await argonAmount.press('Tab');
    expect(await argonotAmount.innerText()).toBe('0.10');
    await argonotAmount.fill('0.08');
    await argonotAmount.press('Tab');
    await argon.getByRole('button', { name: '- Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('0.61');
    expect(await argonotAmount.innerText()).toBe('0.08');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(() => window.miningDashboardFixture.openCapital!());
    await expect.poll(() => argonAmount.innerText()).toBe('0.61');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.10');
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.auctionSnapshot = {
        ...state.auctionSnapshot!,
        blockNumber: state.auctionSnapshot!.blockNumber + 1,
        rivalMaximums: [2_000_000n, 199_000n, 100_000n],
      };
    });
    await expect.poll(() => argon.getByTestId('input-number-trailing').innerText()).toBe('Supports 2 Seats');
    expect(await argonotAmount.innerText()).toBe('0.10');
    expect(await description.innerText()).toContain('allow you to win up to 2 seats.');
  });

  it('funds seats beyond the bid limit and uses remaining wallet funds for a partial final step', async () => {
    await page.evaluate(async () => {
      // The fixed portfolio blocks commands; enter through the same event as its capital button.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: basicEmitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { bot, calculator, wallets, seats } = window.miningDashboardFixture;
      calculator.data.estimatedTransactionFee = 100_000n;
      bot.state!.submittedBidRange = { minimum: 0n, maximum: 600_000n };
      bot.state!.maximumBidMicrogonsPerSeat = 600_000n;
      bot.state!.winningBids = [];
      bot.state!.maxSeatsReductionReason = undefined;
      bot.state!.auctionSnapshot = {
        frameId: 120,
        blockNumber: 24_004,
        seatCount: 3,
        seatGoal: 3,
        bidIncrement: 1_000n,
        minimumBid: 0n,
        micronotsPerSeat: 10_000n,
        availableMinerCount: 3,
        paidBids: [],
        fundedMicrogons: 0n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [2_000_000n, 900_000n, 500_000n],
        isBiddingOpen: true,
      };
      seats.allWinningBids = [];
      Object.assign(wallets.miningBotWallet, {
        availableMicrogons: 611_000n,
        reservedMicrogons: 0n,
        availableMicronots: 10_000n,
        reservedMicronots: 0n,
      });
      Object.assign(wallets.defaultArgonWallet, { availableMicrogons: 3_000_000n, availableMicronots: 25_000n });
      basicEmitter.emit('openMiningCapitalOverlay');
    });
    const overlay = page.getByTestId('MiningCapitalOverlay');
    const argon = overlay.getByTestId('MiningCapitalForm.argonSection');
    const argonot = overlay.getByTestId('MiningCapitalForm.argonotSection');
    const argonAmount = argon.getByTestId('input-number');
    const argonotAmount = argonot.getByTestId('input-number');
    await expect.poll(() => argonAmount.innerText()).toBe('0.61');
    await argon.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('2.01');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.02');
    expect(await argon.getByTestId('input-number-trailing').innerText()).toBe('Supports 2 Seats');
    await argon.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('2.61');
    expect(await argon.getByRole('button', { name: '+ Seat', exact: true }).isDisabled()).toBe(true);
    await argonot.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => argonotAmount.innerText()).toBe('0.025');
    expect(await argonot.getByRole('button', { name: '+ Seat', exact: true }).isDisabled()).toBe(true);
    expect(await page.evaluate(() => window.miningDashboardFixture.bot.state!.submittedBidRange?.maximum)).toBe(
      600_000n,
    );
    await argon.getByRole('button', { name: 'Suggested', exact: true }).click();
    await argonot.getByRole('button', { name: 'Suggested', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('0.61');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.01');
  });

  it('caps suggested seat capital, preserves committed funds, and refreshes shortcuts in the mounted form', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: basicEmitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      document.querySelector('main')!.removeAttribute('inert');
      const { bot, calculator, wallets, seats } = window.miningDashboardFixture;
      calculator.data.estimatedTransactionFee = 100_000n;
      bot.state!.submittedBidRange = { minimum: 0n, maximum: 2_001_000n };
      bot.state!.maximumBidMicrogonsPerSeat = 2_001_000n;
      const paidBid = {
        address: '5SyntheticPaidSeat',
        subAccountIndex: 0,
        bidPosition: 0,
        microgonsPerSeat: 600_000n,
        micronotsStakedPerSeat: 10_000n,
      };
      bot.state!.winningBids = [paidBid];
      seats.allWinningBids = [paidBid];
      bot.state!.auctionSnapshot = {
        frameId: 120,
        blockNumber: 24_004,
        seatCount: 3,
        seatGoal: 3,
        bidIncrement: 1_000n,
        minimumBid: 0n,
        micronotsPerSeat: 10_000n,
        availableMinerCount: 2,
        paidBids: [600_000n],
        fundedMicrogons: 600_000n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [2_000_000n, 900_000n, 500_000n],
        isBiddingOpen: true,
      };
      Object.assign(wallets.miningBotWallet, {
        availableMicrogons: 100_000n,
        availableMicronots: 10_000n,
        reservedMicrogons: 500_000n,
        reservedMicronots: 30_000n,
      });
      Object.assign(wallets.defaultArgonWallet, { availableMicrogons: 2_000_000n, availableMicronots: 15_000n });
      basicEmitter.emit('openMiningCapitalOverlay');
    });
    const overlay = page.getByTestId('MiningCapitalOverlay');
    const argon = overlay.getByTestId('MiningCapitalForm.argonSection');
    const argonot = overlay.getByTestId('MiningCapitalForm.argonotSection');
    const argonAmount = argon.getByTestId('input-number');
    const argonotAmount = argonot.getByTestId('input-number');
    const argonShortfall = overlay.getByTestId('MiningCapitalForm.argonShortfall');
    const argonotShortfall = overlay.getByTestId('MiningCapitalForm.argonotShortfall');
    const argonotRequirement = overlay.getByTestId('MiningCapitalForm.argonotRequirement');
    const capitalNotice = overlay.getByTestId('MiningCapitalForm.capitalNotice');
    await expect.poll(() => argon.getByRole('button', { name: 'Suggested', exact: true }).isEnabled()).toBe(true);
    expect(await argonShortfall.count()).toBe(0);
    expect(await argonotShortfall.count()).toBe(0);
    await argon.getByRole('button', { name: 'Suggested', exact: true }).click();
    expect(await argonotShortfall.count()).toBe(0);
    await argonot.getByRole('button', { name: 'Suggested', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('2.20');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.045');
    expect(await argon.getByRole('button', { name: '+ Seat', exact: true }).isDisabled()).toBe(true);
    expect(await argonShortfall.innerText()).toContain('Your wallet needs 4.51 more ARGN.');
    expect(await argonShortfall.getByRole('button', { name: 'Open', exact: true }).count()).toBe(1);
    expect(await argonotShortfall.count()).toBe(0);
    expect(await argonotRequirement.count()).toBe(0);
    expect(await capitalNotice.count()).toBe(1);
    await argon.getByRole('button', { name: '- Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('1.10');
    expect(await argon.getByRole('button', { name: '- Seat', exact: true }).isDisabled()).toBe(true);
    expect(await argonShortfall.count()).toBe(0);
    expect(await argonotShortfall.count()).toBe(1);
    expect(await argonotShortfall.innerText()).toContain('Your wallet needs 0.005 more ARGNOT.');
    expect(await argonotShortfall.getByRole('button', { name: 'Open', exact: true }).count()).toBe(1);
    expect(await capitalNotice.count()).toBe(1);
    await argonAmount.fill('2.199999');
    await argonAmount.press('Tab');
    expect(await argonAmount.innerText()).toBe('2.20');
    expect(await argonShortfall.count()).toBe(0);
    await argonAmount.fill('2.2');
    await argonAmount.press('Tab');
    expect(await argonShortfall.count()).toBe(1);
    const argonSlider = argon.getByRole('slider', { name: 'ARGN bidding capital', exact: true });
    await argonSlider.focus();
    await argonSlider.press('Home');
    await expect.poll(() => argonShortfall.count()).toBe(0);
    await argonSlider.press('End');
    await expect.poll(() => argonShortfall.count()).toBe(1);
    expect(await argonotShortfall.count()).toBe(0);
    await argonotAmount.fill('0.04');
    await argonotAmount.press('Tab');
    expect(await argonotShortfall.count()).toBe(0);
    expect(await argonShortfall.count()).toBe(1);
    expect(await argonot.getByRole('button', { name: '- Seat', exact: true }).isDisabled()).toBe(true);

    await page.evaluate(async () => {
      // Publish fresh external balances through the production allocation reader.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { wallets } = window.miningDashboardFixture;
      Object.assign(wallets.defaultArgonWallet, { availableMicrogons: 10_000_000n });
      await getMoveCapital().readAllocation({
        sourceWallet: wallets.defaultArgonWallet,
        allocatedWallet: wallets.miningBotWallet,
      });
    });
    await expect.poll(() => overlay.getByTestId('MiningCapitalForm.argonShortfall').count()).toBe(0);
    expect(await overlay.getByTestId('MiningCapitalForm.argonotShortfall').count()).toBe(0);
    expect(await capitalNotice.innerText()).toContain("There's not enough ARGN to fund a seat. Add more below.");
    await argon.getByRole('button', { name: 'Suggested', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('6.71');
    await expect
      .poll(() => argonotRequirement.innerText())
      .toContain("There's only enough ARGNOT to fund 2 of 3 seats. Add more below.");
    await argonot.getByRole('button', { name: 'Suggested', exact: true }).click();
    await expect.poll(() => argonotAmount.innerText()).toBe('0.045');
    expect(await argonotShortfall.innerText()).toContain('Your wallet needs 0.005 more ARGNOT.');
    expect(await argonotRequirement.count()).toBe(0);
    expect(await capitalNotice.count()).toBe(1);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { wallets } = window.miningDashboardFixture;
      wallets.defaultArgonWallet.availableMicronots = 30_000n;
      await getMoveCapital().readAllocation({
        sourceWallet: wallets.defaultArgonWallet,
        allocatedWallet: wallets.miningBotWallet,
      });
    });
    await expect.poll(() => argonotShortfall.count()).toBe(0);
    expect(await argonotRequirement.innerText()).toContain(
      "There's only enough ARGNOT to fund 2 of 3 seats. Add more below.",
    );
    expect(await capitalNotice.count()).toBe(1);
    await argonot.getByRole('button', { name: '+ Seat', exact: true }).click();
    await expect.poll(() => argonAmount.innerText()).toBe('6.71');
    await expect.poll(() => argonotAmount.innerText()).toBe('0.05');
    expect(await capitalNotice.count()).toBe(0);
  });

  it('opens the wallet from a maximum-capital alert and closes Capital', async () => {
    const state = await page.evaluate(() => ({
      ...window.miningDashboardFixture.bot.state!,
      winningBids: [],
      submittedBidRange: { minimum: 0n, maximum: 1_000_000n },
      auctionSnapshot: {
        frameId: 120,
        blockNumber: 24_004,
        seatCount: 1,
        seatGoal: 1,
        bidIncrement: 1_000n,
        minimumBid: 0n,
        micronotsPerSeat: 10_000n,
        availableMinerCount: 1,
        paidBids: [],
        fundedMicrogons: 0n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [500_000n],
        isBiddingOpen: true,
      },
    }));
    await page.goto(`${baseUrl}/iframe.html?id=mining-capital--setup-capital&viewMode=story`, { timeout: 30_000 });
    await page.getByTestId('MiningCapitalOverlay').waitFor();
    await page.evaluate(async state => {
      // Supply an active auction at the bot transport boundary; this preview already mounts the real wallet.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { createDeferred, createTypedEventEmitter } =
        await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const { getMiningFrames } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const frameId = getMiningFrames().currentFrameId;
      const connectDeferred = createDeferred<void>();
      const events: Window['miningDashboardFixture']['client']['events'] = createTypedEventEmitter();
      connectDeferred.resolve();
      Object.assign(getBot(), {
        isReady: true,
        state: {
          ...state,
          currentFrameId: frameId,
          auctionSnapshot: { ...state.auctionSnapshot, frameId },
        },
        getClient: async () => ({ connectDeferred, events }),
      });
      document.querySelector('[data-testid="MiningCapitalOverlay"]')!.removeAttribute('inert');
    }, state);
    const capital = page.getByTestId('MiningCapitalOverlay');
    const notice = capital.getByTestId('MiningCapitalForm.capitalNotice');
    await notice.getByRole('button', { name: 'Open', exact: true }).click();
    await expect.poll(() => capital.isVisible()).toBe(false);
    await expect.poll(() => page.getByTestId('WalletOverlay').isVisible()).toBe(true);
  });

  it.each(['editing', 'reopening'] as const)(
    'clears a previous capital form error on %s while retaining transfer history',
    async action => {
      await connectMiningServer();
      await page.evaluate(async restorePreviousError => {
        // Keep the form, allocation command, and snapshot reader real; fail the next external chain read.
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getMoveCapital } =
          await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
        const { MoveCapital } =
          await browserImport<typeof import('../lib/MoveCapital.ts')>('/src-vue/lib/MoveCapital.ts');
        const { default: basicEmitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
          '/src-vue/emitters/basicEmitter.ts',
        );
        window.miningDashboardFixture.openCapital = () => basicEmitter.emit('openMiningCapitalOverlay');
        Object.assign(window.miningDashboardFixture.wallets.defaultArgonWallet, {
          availableMicrogons: 20_000_000_000n,
          availableMicronots: 2_000_000_000n,
        });
        const capital = getMoveCapital();
        capital.changeAllocation = MoveCapital.prototype.changeAllocation.bind(capital);
        const { blockWatch } = window.miningDashboardFixture;
        const { TransactionTracker } = await browserImport<typeof import('../lib/TransactionTracker.ts')>(
          '/src-vue/lib/TransactionTracker.ts',
        );
        const { getDbPromise } = await browserImport<typeof import('../stores/helpers/dbPromise.ts')>(
          '/src-vue/stores/helpers/dbPromise.ts',
        );
        Object.defineProperty(capital, 'transactionTracker', {
          value: new TransactionTracker(getDbPromise(), blockWatch),
          configurable: true,
        });
        const readSnapshot = blockWatch.getLatestFinalizedSnapshot.bind(blockWatch);
        let readError: string | undefined;
        window.miningDashboardFixture.failNextCapitalRead = message => {
          readError = message;
        };
        blockWatch.getLatestFinalizedSnapshot = async () => {
          if (readError) {
            const message = readError;
            readError = undefined;
            throw new Error(message);
          }
          return await readSnapshot();
        };
        document.querySelector('main')!.removeAttribute('inert');
        if (restorePreviousError) getMoveCapital().data.allocationError = 'Synthetic previous transfer failed';
      }, action === 'reopening');
      await page.evaluate(() => window.miningDashboardFixture.openCapital!());
      const overlay = page.getByTestId('MiningCapitalOverlay');
      const save = overlay.getByRole('button', { name: 'Save Changes', exact: true });
      await save.waitFor();
      await expect.poll(() => overlay.getByText('Synthetic previous transfer failed', { exact: true }).count()).toBe(0);

      const argon = overlay.getByTestId('MiningCapitalForm.argonSection');
      const argonot = overlay.getByTestId('MiningCapitalForm.argonotSection');
      const edits = [
        () => argon.getByTestId('input-number').fill('2000'),
        () => argonot.getByTestId('input-number').fill('40000'),
        () => argon.getByRole('slider').press('ArrowLeft'),
        () => argonot.getByRole('slider').press('ArrowLeft'),
        () => argon.getByRole('button', { name: 'Suggested', exact: true }).click(),
        () => argon.getByRole('button', { name: '- Seat', exact: true }).click(),
        () => argon.getByRole('button', { name: '+ Seat', exact: true }).click(),
        () => argonot.getByRole('button', { name: 'Suggested', exact: true }).click(),
        () => argonot.getByRole('button', { name: '- Seat', exact: true }).click(),
        () => argonot.getByRole('button', { name: '+ Seat', exact: true }).click(),
      ];
      for (const edit of action === 'editing'
        ? edits
        : [
            async () => {
              await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
              await page.evaluate(() => window.miningDashboardFixture.openCapital!());
              await save.waitFor();
            },
          ]) {
        await page.evaluate(() =>
          window.miningDashboardFixture.failNextCapitalRead!('Synthetic current transfer failed'),
        );
        await save.click();
        await expect
          .poll(() => overlay.getByText('Synthetic current transfer failed', { exact: true }).count())
          .toBe(1);
        await page.evaluate(async () => {
          // A fresh balance publication is not a user edit and must preserve the current failure.
          // eslint-disable-next-line @typescript-eslint/no-implied-eval
          const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
          const { getMoveCapital } =
            await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
          const { wallets } = window.miningDashboardFixture;
          await getMoveCapital().readAllocation({
            sourceWallet: wallets.defaultArgonWallet,
            allocatedWallet: wallets.miningBotWallet,
          });
          // The command's preparation clears the previous error; restore the historical record as reconciliation can.
          getMoveCapital().data.allocationError = 'Synthetic previous transfer failed';
        });
        await expect
          .poll(() => overlay.getByText('Synthetic current transfer failed', { exact: true }).count())
          .toBe(1);
        await edit();
        await expect
          .poll(() => overlay.getByText('Synthetic current transfer failed', { exact: true }).count())
          .toBe(0);
        await expect
          .poll(() => overlay.getByText('Synthetic previous transfer failed', { exact: true }).count())
          .toBe(0);
        expect(
          await page.evaluate(async () => {
            // eslint-disable-next-line @typescript-eslint/no-implied-eval
            const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
            const { getMoveCapital } =
              await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
            return getMoveCapital().data.allocationError;
          }),
        ).toBe('Synthetic previous transfer failed');
      }
    },
  );

  it.each([MoveTo.MiningBot, MoveTo.DefaultArgon] as const)(
    'returns to available capital after failed transfers to %s while preserving active progress and failure records',
    async moveTo => {
      await page.evaluate(() => {
        window.miningDashboardFixture.wallets.miningBotWallet.availableMicronots = 2_000_000_000n;
      });
      const { activities, publish } = await connectMiningServer();
      const notice = {
        allocationId: 'synthetic-capital-failure',
        legCount: 1,
        transfers: [
          {
            legIndex: 0,
            hash: '0x' + '34'.repeat(32),
            submittedAtBlockNumber: 24_000,
            mortalityPeriod: 64,
            sourceAddress: '5SyntheticSource',
            destinationAddress: '5SyntheticMiningBot',
            microgons: 10_000_000n,
            micronots: 0n,
          },
        ],
      };
      await activities.notifyCapital(notice, 0);
      await activities.observeCapital({
        allocationId: notice.allocationId,
        hash: notice.transfers[0].hash,
        legIndex: 0,
        checkedThroughBlock: 24_001,
        error: 'Synthetic transfer rejected',
      });
      await publish();
      const status = page.getByTestId('MiningDashboard.capitalStatus');
      await expect.poll(() => status.innerText()).toBe('Available Capital');
      await page.evaluate(async () => {
        // Hold the chain read after the real command begins preparing its retry.
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getMoveCapital } =
          await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
        const { MoveCapital } =
          await browserImport<typeof import('../lib/MoveCapital.ts')>('/src-vue/lib/MoveCapital.ts');
        const { MoveFrom, MoveTo } =
          await browserImport<typeof import('../../core/src/index.ts')>('/core/src/index.ts');
        const { blockWatch, wallets } = window.miningDashboardFixture;
        const { TransactionTracker } = await browserImport<typeof import('../lib/TransactionTracker.ts')>(
          '/src-vue/lib/TransactionTracker.ts',
        );
        const { getDbPromise } = await browserImport<typeof import('../stores/helpers/dbPromise.ts')>(
          '/src-vue/stores/helpers/dbPromise.ts',
        );
        Object.defineProperty(getMoveCapital(), 'transactionTracker', {
          value: new TransactionTracker(getDbPromise(), blockWatch),
          configurable: true,
        });
        const readSnapshot = blockWatch.getLatestFinalizedSnapshot.bind(blockWatch);
        blockWatch.getLatestFinalizedSnapshot = () =>
          new Promise((_, reject) => {
            window.miningDashboardFixture.rejectCapitalRead = () => {
              blockWatch.getLatestFinalizedSnapshot = readSnapshot;
              reject(new Error('Synthetic retry read failed'));
            };
          });
        const capital = getMoveCapital();
        capital.changeAllocation = MoveCapital.prototype.changeAllocation.bind(capital);
        void capital
          .changeAllocation({
            targetMicrogons: 10_000_000n,
            targetMicronots: 0n,
            sourceWallet: wallets.defaultArgonWallet,
            allocatedWallet: wallets.miningBotWallet,
            allocateFrom: MoveFrom.DefaultArgon,
            allocateTo: MoveTo.MiningBot,
          })
          .catch(() => undefined);
      });
      await expect.poll(() => status.innerText()).toBe('Updating Capital');
      expect((await activities.snapshot()).capital?.status).toBe('invalidated');
      await page.evaluate(() => window.miningDashboardFixture.rejectCapitalRead!());
      await expect.poll(() => status.innerText()).toBe('Available Capital');

      const previousRevision = (await activities.snapshot()).capital!.revision;
      const hash = await publishPendingCapitalTransfer({
        id: 'synthetic-capital-retry',
        miningActivityRevision: previousRevision,
        legs: [
          {
            moveFrom: moveTo === MoveTo.MiningBot ? MoveFrom.DefaultArgon : MoveFrom.MiningBot,
            moveTo,
            assetsToMove: { ARGN: 100_000_000n },
          },
        ],
      });
      // Submission has finished preparing; the bot still reports the previous failed allocation.
      await expect.poll(() => status.innerText()).toBe('Updating Capital');
      expect((await activities.snapshot()).capital?.status).toBe('invalidated');
      await page.evaluate(async () => {
        // The local transfer can finalize while the bot notice is still delayed.
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getMoveCapital } =
          await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
        const { TransactionStatus } = await browserImport<typeof import('../lib/db/TransactionsTable.ts')>(
          '/src-vue/lib/db/TransactionsTable.ts',
        );
        const tx = getMoveCapital().data.latestAllocationChange!.tx;
        Object.assign(tx, {
          status: TransactionStatus.Finalized,
          isFinalized: true,
          blockHeight: 24_005,
          blockHash: '0x' + '78'.repeat(32),
          blockTime: new Date(),
          blockExtrinsicIndex: 0,
          finalizedHeadHeight: 24_005,
          finalizedHeadTime: new Date(),
        });
        getMoveCapital().data.pendingAllocationChange = undefined;
      });
      await expect.poll(() => status.innerText()).toBe('Available Capital');
      const retry = {
        ...notice,
        allocationId: 'synthetic-capital-retry',
        transfers: [{ ...notice.transfers[0], hash }],
      };
      await activities.notifyCapital(retry, previousRevision);
      await publish();
      await expect.poll(() => status.innerText()).toBe('Updating Capital');
      await activities.observeCapital({
        allocationId: retry.allocationId,
        hash: retry.transfers[0].hash,
        legIndex: 0,
        checkedThroughBlock: 24_002,
        applied: true,
      });
      await publish();
      await expect.poll(() => status.innerText()).toBe('Available Capital');
      const nextRevision = (await activities.snapshot()).capital!.revision;
      const nextHash = await publishPendingCapitalTransfer({
        id: 'synthetic-capital-next',
        miningActivityRevision: nextRevision,
        legs: [{ moveFrom: MoveFrom.DefaultArgon, moveTo: MoveTo.MiningBot, assetsToMove: { ARGN: 100_000_000n } }],
      });
      await expect.poll(() => status.innerText()).toBe('Updating Capital');
      await page.evaluate(async () => {
        // A local failure also supersedes the previous server result before notice delivery.
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getMoveCapital } =
          await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
        const { TransactionStatus } = await browserImport<typeof import('../lib/db/TransactionsTable.ts')>(
          '/src-vue/lib/db/TransactionsTable.ts',
        );
        const { getTransactionFailureMessage } = await browserImport<typeof import('../lib/TransactionInfo.ts')>(
          '/src-vue/lib/TransactionInfo.ts',
        );
        const capital = getMoveCapital();
        const txInfo = capital.data.latestAllocationChange!;
        txInfo.tx.status = TransactionStatus.Error;
        txInfo.tx.submissionErrorJson = { message: 'Synthetic local transfer rejected' };
        txInfo.txResult.submissionError = new Error('Synthetic local transfer rejected');
        capital.data.allocationError = getTransactionFailureMessage(txInfo);
        capital.data.pendingAllocationChange = undefined;
        document.querySelector('main')!.removeAttribute('inert');
      });
      await expect.poll(() => status.innerText()).toBe('Available Capital');
      const capitalButton = page.getByRole('button', { name: 'Available Capital', exact: true });
      await capitalButton.hover();
      await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
      expect(
        await page.evaluate(async () => {
          // eslint-disable-next-line @typescript-eslint/no-implied-eval
          const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
          const { getMoveCapital } =
            await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
          return getMoveCapital().data.allocationError;
        }),
      ).toBe('Synthetic local transfer rejected');
      await page.mouse.move(0, 0);
      const next = {
        ...notice,
        allocationId: 'synthetic-capital-next',
        transfers: [{ ...notice.transfers[0], hash: nextHash }],
      };
      await activities.notifyCapital(next, (await activities.snapshot()).capital!.revision);
      await activities.observeCapital({
        allocationId: next.allocationId,
        hash: next.transfers[0].hash,
        legIndex: 0,
        checkedThroughBlock: 24_003,
        error: 'Synthetic next transfer rejected',
      });
      await publish();
      await expect.poll(() => status.innerText()).toBe('Available Capital');
      await capitalButton.hover();
      await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
      expect((await activities.snapshot()).capital).toMatchObject({
        status: 'invalidated',
        reason: 'Synthetic next transfer rejected',
      });
      await page.mouse.move(0, 0);
      const newer = {
        ...notice,
        allocationId: 'synthetic-newer-server-allocation',
        transfers: [{ ...notice.transfers[0], hash: '0x' + '56'.repeat(32) }],
      };
      await activities.notifyCapital(newer, (await activities.snapshot()).capital!.revision);
      await activities.observeCapital({
        allocationId: newer.allocationId,
        hash: newer.transfers[0].hash,
        legIndex: 0,
        checkedThroughBlock: 24_005,
        error: 'Synthetic newer server transfer rejected',
      });
      await publish();
      await capitalButton.hover();
      await expect.poll(() => status.innerText()).toBe('Available Capital');
      await expect.poll(() => page.getByRole('tooltip').count()).toBe(0);
      expect((await activities.snapshot()).capital).toMatchObject({
        status: 'invalidated',
        reason: 'Synthetic newer server transfer rejected',
      });
    },
  );

  it('shows available capital excluding active bids and reservations, and follows the freshest balances without remounting', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { bot, wallets, seats, blockWatch } = window.miningDashboardFixture;
      const wallet = wallets.argonWallets.miningBotWallet;
      wallet.balanceHistory = [
        {
          block: { ...blockWatch.bestBlockHeader, blockNumber: 24_002 },
          availableMicrogons: 6_000_000n,
          reservedMicrogons: 2_000_000n,
          availableMicronots: 3_000_000n,
          reservedMicronots: 7_000_000n,
          microgonsAdded: 0n,
          micronotsAdded: 0n,
          extrinsicEvents: [],
          transfers: [],
        },
      ];
      wallets.argonWallets.bestBlock = { ...blockWatch.bestBlockHeader, blockNumber: 24_002 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
      const ownedBid = {
        address: '5SyntheticFundedMiner',
        fundingAddress: wallet.address,
        subAccountIndex: 0,
        microgonsPerSeat: 4_000_000n,
        maxMicrogonsPerSeat: 9_000_000n,
        fundedMaxMicrogonsPerSeat: 8_000_000n,
      };
      bot.state!.winningBids = [
        ownedBid,
        { address: '5SyntheticRival', fundingAddress: '5SyntheticOtherFunder', microgonsPerSeat: 9_000_000n },
      ];
      bot.state!.botLastActiveBlockNumber = 24_002;
      bot.state!.botCapital = { microgons: 12_000_000n, micronots: 10_000_000n };
      seats.allWinningBids = [{ ...ownedBid, micronotsStakedPerSeat: 1_000_000n }];
      await getMoveCapital().readAllocation({ sourceWallet: wallets.defaultArgonWallet, allocatedWallet: wallet });
    });
    const capital = page.getByTestId('MiningDashboard.botCapital');
    await expect.poll(() => capital.innerText()).toMatch(/^6\.00 ARGN\s+·\s+3\.00 ARGNOT$/);

    await page.evaluate(async () => {
      // Finalization observes a deposit before the wallet subscription or bot has caught up.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { wallets, blockWatch } = window.miningDashboardFixture;
      const snapshot = await blockWatch.getLatestFinalizedSnapshot();
      snapshot.block = { ...snapshot.block, blockNumber: 24_005 };
      const readAccounts = snapshot.api.query.system.account.multi;
      Object.assign(snapshot.api.query.system.account, {
        multi: async (addresses: Parameters<typeof readAccounts>[0]) => {
          const accounts = await readAccounts(addresses);
          return accounts.map((account, index) => {
            if (index !== 1) return account;
            return { ...account, data: { ...account.data, free: 9_000_000n, reserved: 2_000_000n } };
          });
        },
      });
      const readOwnership = snapshot.api.query.ownership.account.multi;
      Object.assign(snapshot.api.query.ownership.account, {
        multi: async (addresses: Parameters<typeof readOwnership>[0]) => {
          const accounts = await readOwnership(addresses);
          return accounts.map((account, index) => (index === 1 ? { ...account, free: 4_000_000n } : account));
        },
      });
      blockWatch.getLatestFinalizedSnapshot = async () => snapshot;
      await getMoveCapital().readAllocation({
        sourceWallet: wallets.defaultArgonWallet,
        allocatedWallet: wallets.miningBotWallet,
      });
    });
    await expect.poll(() => capital.innerText()).toMatch(/^9\.00 ARGN\s+·\s+4\.00 ARGNOT$/);

    await page.evaluate(() => {
      // A delayed wallet observation cannot replace the newer finalized allocation.
      const { wallets } = window.miningDashboardFixture;
      const wallet = wallets.argonWallets.miningBotWallet;
      wallet.balanceHistory = [
        {
          ...wallet.latestBalanceChange!,
          block: { ...wallet.latestBalanceChange!.block, blockNumber: 24_003 },
          availableMicrogons: 8_000_000n,
        },
      ];
      wallets.argonWallets.bestBlock = { ...wallets.argonWallets.bestBlock!, blockNumber: 24_003 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
    });
    await expect.poll(() => capital.innerText()).toMatch(/^9\.00 ARGN\s+·\s+4\.00 ARGNOT$/);

    await page.evaluate(() => {
      const { bot, wallets } = window.miningDashboardFixture;
      // The bot's activity cursor can advance while its capital estimate is still old.
      bot.state!.botLastActiveBlockNumber = 24_006;
      const wallet = wallets.argonWallets.miningBotWallet;
      wallet.balanceHistory = [
        {
          ...wallet.latestBalanceChange!,
          block: { ...wallet.latestBalanceChange!.block, blockNumber: 24_005 },
          availableMicrogons: 9_000_000n,
          availableMicronots: 4_000_000n,
        },
      ];
      wallets.argonWallets.bestBlock = { ...wallets.argonWallets.bestBlock!, blockNumber: 24_005 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
    });
    await expect.poll(() => capital.innerText()).toMatch(/^9\.00 ARGN\s+·\s+4\.00 ARGNOT$/);

    await page.evaluate(() => {
      const { wallets } = window.miningDashboardFixture;
      const wallet = wallets.argonWallets.miningBotWallet;
      wallet.balanceHistory = [
        {
          ...wallet.latestBalanceChange!,
          block: { ...wallet.latestBalanceChange!.block, blockNumber: 24_006 },
          availableMicrogons: 14_000_000n,
          availableMicronots: 5_000_000n,
        },
      ];
      wallets.argonWallets.bestBlock = { ...wallets.argonWallets.bestBlock!, blockNumber: 24_006 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
    });
    // Reserved balances and active bids are excluded from both available amounts.
    await expect.poll(() => capital.innerText()).toMatch(/^14\.00 ARGN\s+·\s+5\.00 ARGNOT$/);

    await page.evaluate(() => {
      const { bot, wallets } = window.miningDashboardFixture;
      const wallet = wallets.argonWallets.miningBotWallet;
      wallet.balanceHistory = [
        {
          ...wallet.latestBalanceChange!,
          block: { ...wallet.latestBalanceChange!.block, blockNumber: 24_007 },
          availableMicrogons: 12_000_000n,
        },
      ];
      wallets.argonWallets.bestBlock = { ...wallets.argonWallets.bestBlock!, blockNumber: 24_007 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
      // Available balances do not depend on a matching bot snapshot.
      bot.state!.botCapital = { microgons: 15_000_000n, micronots: 10_000_000n };
    });
    await expect.poll(() => capital.innerText()).toMatch(/^12\.00 ARGN\s+·\s+5\.00 ARGNOT$/);
    await page.evaluate(() => {
      const { bot } = window.miningDashboardFixture;
      bot.state!.botLastActiveBlockNumber = 24_007;
      bot.state!.winningBids[0].microgonsPerSeat = 6_000_000n;
    });
    await expect.poll(() => capital.innerText()).toMatch(/^12\.00 ARGN\s+·\s+5\.00 ARGNOT$/);

    await page.evaluate(() => {
      const { bot, wallets } = window.miningDashboardFixture;
      const wallet = wallets.argonWallets.miningBotWallet;
      wallet.balanceHistory = [
        {
          ...wallet.latestBalanceChange!,
          block: { ...wallet.latestBalanceChange!.block, blockNumber: 24_008 },
          availableMicrogons: 10_000_000n,
        },
      ];
      wallets.argonWallets.bestBlock = { ...wallets.argonWallets.bestBlock!, blockNumber: 24_008 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
      bot.state!.botLastActiveBlockNumber = 24_009;
    });
    await expect.poll(() => capital.innerText()).toMatch(/^10\.00 ARGN\s+·\s+5\.00 ARGNOT$/);
    await page.evaluate(() => {
      // A quiet block advances wallet coverage without replacing the last balance observation.
      const { wallets } = window.miningDashboardFixture;
      wallets.argonWallets.bestBlock = { ...wallets.argonWallets.bestBlock!, blockNumber: 24_009 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
    });
    await expect.poll(() => capital.innerText()).toMatch(/^10\.00 ARGN\s+·\s+5\.00 ARGNOT$/);

    await page.evaluate(() => {
      const { bot, wallets } = window.miningDashboardFixture;
      // Missing bid funding identity cannot block a newer available balance.
      delete bot.state!.winningBids[0].fundingAddress;
      bot.state!.botLastActiveBlockNumber = 24_010;
      const wallet = wallets.argonWallets.miningBotWallet;
      wallet.balanceHistory = [
        {
          ...wallet.latestBalanceChange!,
          block: { ...wallet.latestBalanceChange!.block, blockNumber: 24_010 },
          availableMicrogons: 11_000_000n,
        },
      ];
      wallets.argonWallets.bestBlock = { ...wallets.argonWallets.bestBlock!, blockNumber: 24_010 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
    });
    await expect.poll(() => capital.innerText()).toMatch(/^11\.00 ARGN\s+·\s+5\.00 ARGNOT$/);
    await page.evaluate(async () => {
      // A late allocation read from an older block cannot replace newer live funds.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMoveCapital } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { wallets } = window.miningDashboardFixture;
      await getMoveCapital().readAllocation({
        sourceWallet: wallets.defaultArgonWallet,
        allocatedWallet: wallets.miningBotWallet,
      });
    });
    await expect.poll(() => capital.innerText()).toMatch(/^11\.00 ARGN\s+·\s+5\.00 ARGNOT$/);

    await page.evaluate(() => {
      const { wallets } = window.miningDashboardFixture;
      const wallet = wallets.argonWallets.miningBotWallet;
      wallet.balanceHistory = [
        {
          ...wallet.latestBalanceChange!,
          block: { ...wallet.latestBalanceChange!.block, blockNumber: 24_011 },
          availableMicrogons: 0n,
          reservedMicrogons: 13_000_000n,
          availableMicronots: 0n,
          reservedMicronots: 12_000_000n,
        },
      ];
      wallets.argonWallets.bestBlock = { ...wallets.argonWallets.bestBlock!, blockNumber: 24_011 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
    });
    await expect.poll(() => capital.innerText()).toMatch(/^0\.00 ARGN\s+·\s+0\.00 ARGNOT$/);

    await page.evaluate(() => {
      const { wallets } = window.miningDashboardFixture;
      const wallet = wallets.argonWallets.miningBotWallet;
      wallet.balanceHistory = [
        {
          ...wallet.latestBalanceChange!,
          block: { ...wallet.latestBalanceChange!.block, blockNumber: 24_012 },
          availableMicrogons: 4_000_000n,
          reservedMicrogons: 9_000_000n,
          availableMicronots: 2_000_000n,
          reservedMicronots: 10_000_000n,
        },
      ];
      wallets.argonWallets.bestBlock = { ...wallets.argonWallets.bestBlock!, blockNumber: 24_012 };
      wallets.argonWallets.events.emit('sync:best', wallets.argonWallets.bestBlock);
    });
    await expect.poll(() => capital.innerText()).toMatch(/^4\.00 ARGN\s+·\s+2\.00 ARGNOT$/);
  });

  it('shows an affordable pending maximum and leaves submitting after a capped increase settles', async () => {
    const submittedBid = page.getByTestId('MiningDashboard.submittedBid');
    const bidRectangle = page.getByRole('button', { name: "Set today's high bid", exact: true });
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      Object.assign(state, {
        currentAuctionSeatCount: 10,
        botCapital: { microgons: 4_000_000n, micronots: 10_000_000n },
        winningBids: [
          {
            address: '5SyntheticOurBid',
            subAccountIndex: 0,
            microgonsPerSeat: 1_000_000n,
            maxMicrogonsPerSeat: 2_000_000n,
            fundedMaxMicrogonsPerSeat: 2_000_000n,
          },
        ],
      });
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.00 TO ₳2.00');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 5_000_000n;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.00 TO ₳2.00');
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');

    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.bot.state!, {
        isBidInProgress: true,
        pendingBidIncreaseMaxMicrogonsPerSeat: 3_900_000n,
      });
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.00 TO ₳2.00');
    await expect
      .poll(() => page.getByTestId('MiningDashboard.bidStatus').innerText())
      .toBe('Increasing High Bid By ₳1.90');

    // Current clients remain usable with an older server that omits the optional pending amount.
    await page.evaluate(() => {
      delete window.miningDashboardFixture.bot.state!.pendingBidIncreaseMaxMicrogonsPerSeat;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.00 TO ₳2.00');
    await expect.poll(() => page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Increasing High Bid');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.pendingBidIncreaseMaxMicrogonsPerSeat = 3_900_000n;
      Object.assign(window.miningDashboardFixture.bot, { isReady: false });
    });
    await page.getByTestId('MiningStartingBot').waitFor();
    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.bot, { isReady: true });
    });
    await page.getByTestId('MiningDashboard').waitFor();
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.00 TO ₳2.00');

    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids[0].maxMicrogonsPerSeat = 3_900_000n;
      state.winningBids[0].fundedMaxMicrogonsPerSeat = 3_900_000n;
      state.pendingBidIncreaseMaxMicrogonsPerSeat = undefined;
      state.isBidInProgress = false;
      state.botLastActiveBlockNumber += 1;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.00 TO ₳3.90');
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
    expect(await submittedBid.evaluate(element => element.getAnimations().length)).toBe(0);

    // A current bot distinguishes a reduction from an unknown increase on an older server.
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.maximumBidMicrogonsPerSeat = 1_500_000n;
      state.pendingBidIncreaseMaxMicrogonsPerSeat = null;
      state.isBidInProgress = true;
      state.winningBids.push({
        address: '5SyntheticOtherOwnedBid',
        subAccountIndex: 1,
        microgonsPerSeat: 10_000n,
        maxMicrogonsPerSeat: 100_000n,
        fundedMaxMicrogonsPerSeat: 100_000n,
      });
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳0.01 TO ₳3.90');
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Decreasing High Bid By ₳2.40');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 2_000_000n;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳0.01 TO ₳3.90');
    expect(await bidRectangle.getByText(/^Increasing High Bid/).count()).toBe(0);
  });

  it('shows the submitted range from owned bids separately from the network price and configured maximum', async () => {
    const submittedBid = page.getByTestId('MiningDashboard.submittedBid');
    await page.evaluate(() => {
      const { bot, calculator } = window.miningDashboardFixture;
      calculator.data.micronotsToMineThisSeat = 2_000_000n;
      calculator.data.microgonExchangeRateTo.ARGNOT = 3_000_000n;
      Object.assign(bot.state!, {
        maximumBidMicrogonsPerSeat: 2_000_000n,
        currentAuctionSeatCount: 10,
        winningBids: [
          { address: '5SyntheticNetworkBid', microgonsPerSeat: 900_000n, fundedMaxMicrogonsPerSeat: 3_900_000n },
          {
            address: '5SyntheticOurBid1',
            subAccountIndex: 0,
            microgonsPerSeat: 1_300_000n,
            maxMicrogonsPerSeat: 1_700_000n,
            fundedMaxMicrogonsPerSeat: 1_700_000n,
          },
          {
            address: '5SyntheticOurBid2',
            subAccountIndex: 1,
            microgonsPerSeat: 1_200_000n,
            maxMicrogonsPerSeat: 1_600_000n,
            fundedMaxMicrogonsPerSeat: 1_600_000n,
          },
        ],
      });
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.20 TO ₳1.70');
    expect(await page.getByTestId('MiningDashboard.lowestBid').innerText()).toBe('₳0.90');
    expect(await page.getByTestId('MiningDashboard.winningBids').innerText()).toBe('2');
    expect(await page.getByTestId('MiningDashboard.auctionSeats').innerText()).toBe('10');
    // One seat earns 1.10 ARGN plus 2 ARGNOT valued at 3 ARGN each, before bidding costs.
    const currentValue = page.getByTestId('MiningDashboard.currentValue');
    await expect.poll(() => currentValue.innerText()).toBe('₳7.10');

    for (const width of [1100, 1200, 1800]) {
      await page.setViewportSize({ width, height: 900 });
      const center = await page.getByRole('button', { name: "Set today's high bid" }).boundingBox();
      const price = await page.getByTestId('MiningDashboard.lowestBid').locator('..').boundingBox();
      const seats = await page.getByTestId('MiningDashboard.winningBids').locator('../..').boundingBox();
      const value = await currentValue.locator('..').boundingBox();
      const returns = await page.getByTestId('MiningDashboard.expectedReturn').locator('..').boundingBox();
      const capital = await page.getByTestId('MiningDashboard.botCapital').locator('..').boundingBox();
      expect(center!.width).toBeGreaterThan(price!.width);
      expect(seats!.width).toBeLessThan(price!.width);
      expect(center!.y).toBeGreaterThanOrEqual(seats!.y + seats!.height);
      expect(seats!.x + seats!.width / 2).toBeCloseTo(center!.x + center!.width / 2, 0);
      expect(seats!.y).toBeCloseTo(returns!.y, 0);
      expect(seats!.y).toBeCloseTo(capital!.y, 0);
      const seatLabel = await page
        .getByRole('button', { name: 'View winning mining bids' })
        .locator(':scope > span')
        .first()
        .boundingBox();
      const returnLabel = await page.getByText('Estimated Return', { exact: true }).boundingBox();
      const capitalLabel = await page.getByTestId('MiningDashboard.capitalStatus').boundingBox();
      expect(seatLabel!.y).toBeCloseTo(returnLabel!.y, 0);
      expect(seatLabel!.y).toBeCloseTo(capitalLabel!.y, 0);
      expect(value!.x).toBeGreaterThanOrEqual(center!.x + center!.width);
      expect(value!.y).toBeCloseTo(price!.y, 0);
      expect(await submittedBid.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    }

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      window.miningDashboardFixture.bot.loadServerConfig = async () => undefined;
      emitter.emit('openBotEditOverlay');
    });
    await expect.poll(() => page.getByTestId('MiningConfig.totalRevenue').innerText()).toBe('₳7.10');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    await page.evaluate(() => {
      window.miningDashboardFixture.calculator.data.microgonExchangeRateTo.ARGNOT = 4_000_000n;
      const state = window.miningDashboardFixture.bot.state!;
      state.maximumBidMicrogonsPerSeat = 5_000_000n;
      state.winningBids[2].microgonsPerSeat = 1_400_000n;
      state.winningBids[2].maxMicrogonsPerSeat = 1_800_000n;
      state.winningBids[2].fundedMaxMicrogonsPerSeat = 1_800_000n;
    });
    const bidRectangle = page.getByRole('button', { name: "Set today's high bid", exact: true });
    await expect.poll(() => page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳1.80');
    expect(await submittedBid.evaluate(element => element.getAnimations().length)).toBe(0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await submittedBid.evaluate(element => getComputedStyle(element).animationName)).toBe('none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // A first applied maximum must not hide the update still needed by another owned bid.
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.isBidInProgress = true;
      state.pendingBidIncreaseMaxMicrogonsPerSeat = 5_000_000n;
      state.botLastActiveBlockNumber += 1;
      state.winningBids[1].maxMicrogonsPerSeat = 5_000_000n;
      state.winningBids[1].fundedMaxMicrogonsPerSeat = 5_000_000n;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳5.00');
    expect(await bidRectangle.getByText(/^Increasing High Bid/).count()).toBe(1);
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids[2].maxMicrogonsPerSeat = 5_000_000n;
      state.winningBids[2].fundedMaxMicrogonsPerSeat = 5_000_000n;
      state.isBidInProgress = false;
      state.pendingBidIncreaseMaxMicrogonsPerSeat = undefined;
      state.botLastActiveBlockNumber += 1;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳5.00');
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
    expect(await submittedBid.evaluate(element => element.getAnimations().length)).toBe(0);

    // Reconstruct feedback from a pending canonical snapshot after an inclusion is retracted.
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids[2].maxMicrogonsPerSeat = 1_800_000n;
      state.winningBids[2].fundedMaxMicrogonsPerSeat = 1_800_000n;
      state.isBidInProgress = true;
      state.pendingBidIncreaseMaxMicrogonsPerSeat = 5_000_000n;
      state.botLastActiveBlockNumber += 1;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳5.00');
    expect(await bidRectangle.getByText(/^Increasing High Bid/).count()).toBe(1);
    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.bot, { isReady: false });
    });
    await page.getByTestId('MiningStartingBot').waitFor();
    expect(await page.getByTestId('MiningDashboard').count()).toBe(0);
    await page.evaluate(() => {
      Object.assign(window.miningDashboardFixture.bot, { isReady: true });
    });
    await page.getByTestId('MiningDashboard').waitFor();
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳5.00');
    expect(await bidRectangle.getByText(/^Increasing High Bid/).count()).toBe(1);
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids[2].maxMicrogonsPerSeat = 5_000_000n;
      state.winningBids[2].fundedMaxMicrogonsPerSeat = 5_000_000n;
      state.isBidInProgress = false;
      state.pendingBidIncreaseMaxMicrogonsPerSeat = undefined;
      state.botLastActiveBlockNumber += 1;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳5.00');

    // Lower available funding does not submit a new standing maximum.
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids[1].fundedMaxMicrogonsPerSeat = 1_700_000n;
      state.winningBids[2].fundedMaxMicrogonsPerSeat = 1_800_000n;
      state.isBidInProgress = true;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳1.80');
    expect(await bidRectangle.getByText(/^Increasing High Bid/).count()).toBe(0);
    // An older bot omits raw maxima; retain its existing range without inferring a submission.
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      delete state.winningBids[1].maxMicrogonsPerSeat;
      delete state.winningBids[2].maxMicrogonsPerSeat;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳1.80');
    expect(await bidRectangle.getByText(/^Increasing High Bid/).count()).toBe(0);
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.isBidInProgress = false;
      for (const bid of state.winningBids.filter(bid => bid.subAccountIndex !== undefined)) {
        bid.maxMicrogonsPerSeat = 5_000_000n;
        bid.fundedMaxMicrogonsPerSeat = 5_000_000n;
      }
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳5.00');

    // A newly published idle result also ends the feedback when a higher maximum is unaffordable.
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat = 6_000_000n;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳5.00');
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.botLastActiveBlockNumber += 1;
      state.maxSeatsReductionReason = 'insufficient-argon-balance';
      state.nextBid = undefined;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳5.00');
    expect(await bidRectangle.getByText(/^Increasing High Bid/).count()).toBe(0);
    await expect.poll(() => currentValue.innerText()).toBe('₳9.10');
    expect(await page.getByTestId('MiningDashboard.lowestBid').innerText()).toBe('₳0.90');

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[1].fundedMaxMicrogonsPerSeat = undefined;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('Loading Data');
    await expect.poll(() => page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
    const bidHeight = (await submittedBid.locator('..').boundingBox())!.height;
    await page.evaluate(() => {
      document.querySelector('main')!.removeAttribute('inert');
      window.miningDashboardFixture.bot.state!.botLastActiveBlockNumber = 0;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('Loading Data');
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
    expect((await submittedBid.locator('..').boundingBox())!.height).toBe(bidHeight);
    await submittedBid.locator('..').hover();
    await expect.poll(() => page.getByRole('tooltip').innerText()).toContain('Waiting for complete current bid data.');
    expect(await page.getByRole('tooltip').innerText()).not.toContain('Showing the last-known complete bid range.');
    await page.mouse.move(0, 0);
    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.botLastActiveBlockNumber = 24_000;
      state.winningBids[1].fundedMaxMicrogonsPerSeat = 5_000_000n;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳1.30 TO ₳5.00');
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids.splice(1);
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳0.00 TO ₳6.00');
    expect(await page.getByTestId('MiningDashboard.winningBids').innerText()).toBe('0');
    expect(await page.getByTestId('MiningDashboard.lowestBid').innerText()).toBe('₳3.90');

    await page.evaluate(() => {
      const state = window.miningDashboardFixture.bot.state!;
      state.winningBids = [];
      state.botLastActiveBlockNumber = 0;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('Loading Data');
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
    expect((await submittedBid.locator('..').boundingBox())!.height).toBe(bidHeight);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.botLastActiveBlockNumber = 24_000;
    });
    await expect.poll(() => submittedBid.innerText()).toBe('₳0.00 TO ₳6.00');
  });

  it('shows saved miner and funding-account labels in seat tooltips, with OTHER for unknown accounts', async () => {
    const [minerAddress, fundingAddress] = [41, 42].map(byte => encodeAddress(new Uint8Array(32).fill(byte)));
    await page.evaluate(
      async ({ minerAddress, fundingAddress }) => {
        document.querySelector('main')!.removeAttribute('inert');
        const { bot, seats } = window.miningDashboardFixture;
        const client = await bot.getClient();
        const fetch = client.fetch.bind(client);
        // Only the external bot snapshot is replaced; tooltip rendering and contact lookup remain real.
        client.fetch = (async (...args) => {
          if (args[0] !== '/mining-frame') return fetch(...args);
          if (typeof args[1] !== 'number') throw new Error('Missing mining frame ID');
          const detail = await fetch('/mining-frame', args[1]);
          return {
            ...detail,
            slots: detail.slots.map(slot => ({
              ...slot,
              seats: slot.seats.map(seat => {
                if (seat.id !== 'A2' || !seat.miner) return seat;
                return { ...seat, miner: { ...seat.miner, address: minerAddress, fundingAddress } };
              }),
            })),
          };
        }) as typeof client.fetch;
        seats.financialRevision += 1;
      },
      { minerAddress, fundingAddress },
    );

    const grid = page.locator('.seat-grid');
    const tooltip = page.getByText('Seat A2', { exact: true }).locator('..');
    await grid.getByRole('button', { name: 'A2', exact: true }).hover();
    await expect.poll(() => tooltip.innerText()).toContain('(OTHER)');

    await page.evaluate(async address => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
        '/src-vue/stores/addressBook.ts',
      );
      await getAddressBook().saveContact({ name: 'Example Operator', address });
    }, fundingAddress);
    await expect.poll(() => tooltip.innerText()).toContain('(Example Operator)');

    await page.evaluate(async address => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
        '/src-vue/stores/addressBook.ts',
      );
      await getAddressBook().saveContact({ name: 'Example Miner', address });
    }, minerAddress);
    await expect.poll(() => tooltip.innerText()).toContain('(Example Miner)');
  });

  it('updates a mounted Current Price account label after the bot repairs an older bid record', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-overview--price-history&viewMode=story`);
    const overlay = page.getByTestId('MiningPriceHistoryOverlay');
    await overlay.waitFor();
    const address = encodeAddress(new Uint8Array(32).fill(23));
    const fundingAddress = encodeAddress(new Uint8Array(32).fill(30));
    NetworkConfig.setNetwork('dev-docker');
    const directory = await mkdtemp(Path.join(tmpdir(), 'price-history-labels-'));
    const storage = new Storage(directory);
    const recorder = new History(storage, 121);
    recorder.handleIncomingBids({
      tick: 2_000_040,
      blockNumber: 24_000,
      frameId: 121,
      nextEntrants: [{ address, bidMicrogons: 52_000_000n }],
      isReloadingInitialState: false,
    });
    await recorder.handleShutdown();
    const history = new History(storage, 121);
    const registry = getOfflineRegistry();
    let releaseRepair!: () => void;
    const archiveReady = new Promise<void>(resolve => {
      releaseRepair = resolve;
    });
    // The historical chain transport is delayed; recording, repair, persistence and rendering remain real.
    const blockWatch = {
      finalizedBlockHeader: { blockNumber: 24_000 },
      withBackgroundArchiveRead: <T>(read: () => Promise<T>) => read(),
      getHeader: async () => ({ blockNumber: 24_000, blockHash: `0x${'01'.repeat(32)}` }),
      getApi: async () =>
        runtimeClient({
          registry,
          query: {
            miningSlot: {
              bidsForNextSlotCohort: async () => {
                await archiveReady;
                return registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [
                  { accountId: address, externalFundingAccount: fundingAddress, bid: 52_000_000n },
                ]);
              },
            },
          },
        }) as unknown as ArgonApi,
    } as unknown as BlockWatch;
    await page.route('**/__recorded-mining-history', async route => {
      await route.fulfill({
        contentType: 'application/json',
        body: JsonExt.stringify(await history.getForFrame(121, blockWatch)),
      });
    });
    try {
      await page.evaluate(
        async ({ address, fundingAddress }) => {
          // eslint-disable-next-line @typescript-eslint/no-implied-eval
          const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
          const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
          const { JsonExt } = await browserImport<typeof import('../../core/src/JsonExt.ts')>('/core/src/JsonExt.ts');
          const bot = getBot();
          bot.state!.winningBids = [{ address, fundingAddress, bidPosition: 0, microgonsPerSeat: 52_000_000n }];
          const client = await bot.getClient();
          const fetch = (client.fetch as Mock<typeof client.fetch>).getMockImplementation()!;
          (client.fetch as Mock<typeof client.fetch>).mockImplementation((async (
            method: IBotApiMethod,
            frameId: number,
          ) => {
            if (method !== '/history') return fetch(method, frameId);
            return JsonExt.parse(await (await globalThis.fetch('/__recorded-mining-history')).text());
          }) as typeof client.fetch);
        },
        { address, fundingAddress },
      );
      await overlay.press('Escape');
      await overlay.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'View mining price history' }).click();
      const account = overlay.getByRole('table').locator('tbody tr').first().locator('td').nth(1);
      await expect.poll(() => account.getAttribute('title')).toBe(address);
      await page.evaluate(async address => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
          '/src-vue/stores/addressBook.ts',
        );
        await getAddressBook().saveContact({ name: 'Test Price Setter', address });
      }, fundingAddress);
      expect(await account.innerText()).not.toContain('Test Price Setter');
      expect(await account.locator('..').innerText()).toContain('₳52.00');
      releaseRepair();
      await expect.poll(() => account.innerText(), { timeout: 10_000 }).toContain('Test Price Setter');
      expect(
        await account.getByText(`${address.slice(0, 8)}...${address.slice(-10)}`, { exact: true }).isVisible(),
      ).toBe(true);
      expect(
        await account
          .getByText('Test Price Setter', { exact: true })
          .evaluate(label => getComputedStyle(label).backgroundColor),
      ).toBe('oklch(0.929 0.013 255.508)');
      expect(await account.getAttribute('title')).toBe(address);
      expect(await account.locator('..').innerText()).toContain('₳52.00');
    } finally {
      releaseRepair();
      await history.handleShutdown();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('opens Current Price history, preserves it after a failed refresh, and follows live prices and frame changes', async () => {
    await page.close();
    page = await browser.newPage({ timezoneId: 'America/Chicago' });
    page.setDefaultTimeout(5_000);
    await page.addInitScript(() => performance.setResourceTimingBufferSize(2_000));
    await page.goto(`${baseUrl}/iframe.html?id=mining-overview--price-history&viewMode=story`, { timeout: 30_000 });
    const overlay = page.getByTestId('MiningPriceHistoryOverlay');
    const rows = overlay.getByRole('table', { name: 'Recorded mining prices' }).locator('tbody tr');
    await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(3);
    expect(await overlay.getByRole('columnheader').allTextContents()).toEqual([
      'Timestamp',
      'Account',
      'Price per Seat',
      'Change',
    ]);
    expect(await rows.first().innerText()).toMatch(
      /Aug 15, 2026 6:56:00 AM\s+5SyntheticCompetitor2\s+₳52\.00\s+\+\s*₳6\.00/,
    );
    const latestAccount = rows.first().locator('td').nth(1);
    expect(await latestAccount.getAttribute('title')).toBe('5SyntheticCompetitor2');
    expect(await rows.last().locator('td').nth(1).innerText()).toContain('5SyntheticOurBid1');
    expect(
      await rows
        .last()
        .locator('td')
        .nth(1)
        .getByText('You', { exact: true })
        .evaluate(label => getComputedStyle(label).backgroundColor),
    ).toBe('rgb(166, 0, 212)');
    expect(await rows.last().locator('td').nth(1).getAttribute('title')).toBe('5SyntheticOurBid1');
    expect(await latestAccount.evaluate(cell => cell.scrollWidth <= cell.clientWidth)).toBe(true);
    expect(await rows.last().locator('td').first().innerText()).toBe('Aug 15, 2026 6:36:00 AM');
    expect(await rows.last().innerText()).toContain('First price');
    expect(await overlay.getByRole('img').isVisible()).toBe(true);
    const chart = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const chartUrl = performance
        .getEntriesByType('resource')
        .map(item => item.name)
        .find(name => /\/chart__js\.js(?:\?|$)/.test(name))!;
      const { Chart } = await browserImport<typeof import('chart.js')>(chartUrl);
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="MiningPriceHistoryOverlay"] canvas')!;
      const chart = Chart.getChart(canvas)!;
      chart.tooltip!.setActiveElements([{ datasetIndex: 0, index: 2 }], { x: 0, y: 0 });
      chart.update('none');
      return {
        points: chart.data.datasets[0].data,
        ticks: chart.scales.x.ticks.map(tick => tick.label),
        tooltip: chart.tooltip!.title,
      };
    });
    expect(chart.points).toEqual([
      { x: Date.UTC(2026, 7, 15, 11, 36), y: 40 },
      { x: Date.UTC(2026, 7, 15, 11, 46), y: 46 },
      { x: Date.UTC(2026, 7, 15, 11, 56), y: 52 },
    ]);
    expect(chart.ticks.length).toBeGreaterThan(1);
    expect(chart.ticks.every(label => /^6:\d{2} AM$/.test(String(label)))).toBe(true);
    expect(chart.tooltip).toEqual(['Aug 15, 2026 6:56:00 AM']);
    await overlay.press('Escape');
    await overlay.waitFor({ state: 'hidden' });
    const priceButton = page.getByRole('button', { name: 'View mining price history' });
    await priceButton.focus();
    await priceButton.press('Enter');
    await expect.poll(() => rows.count()).toBe(3);

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const { getMyMiningSeats } = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const bot = getBot();
      const client = await bot.getClient();
      const { getBlockWatch } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      window.miningPriceHistoryFixture = { bot, client, seats: getMyMiningSeats(), blockWatch: getBlockWatch() };
      (client.fetch as Mock<typeof client.fetch>).mockRejectedValueOnce(new Error('Synthetic history unavailable'));
    });
    await expect
      .poll(() => overlay.getByRole('alert').innerText(), { timeout: 10_000 })
      .toContain('Synthetic history unavailable');
    expect(await rows.count()).toBe(3);
    await overlay.getByRole('button', { name: 'Retry' }).click();
    await expect.poll(() => overlay.getByRole('alert').count()).toBe(0);
    expect(await rows.count()).toBe(3);

    expect(
      await page.evaluate(() => {
        const { blockWatch } = window.miningPriceHistoryFixture;
        return (blockWatch.getBlockTime as Mock<typeof blockWatch.getBlockTime>).mock.calls.map(([block]) => block);
      }),
    ).toEqual([23_980, 23_990, 24_000]);

    await page.evaluate(async () => {
      const { bot, client, blockWatch } = window.miningPriceHistoryFixture;
      (blockWatch.getBlockTime as Mock<typeof blockWatch.getBlockTime>).mockRejectedValueOnce(
        new Error('Synthetic block timestamp unavailable'),
      );
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BotActivityType } = await browserImport<typeof import('../../core/src/interfaces/IHistoryFile.ts')>(
        '/core/src/interfaces/IHistoryFile.ts',
      );
      const fetch = (client.fetch as Mock<typeof client.fetch>).getMockImplementation()!;
      (client.fetch as Mock<typeof client.fetch>).mockImplementation((async (
        method: IBotApiMethod,
        frameId: number,
      ) => {
        if (method !== '/history' || frameId !== 121) return fetch(method, frameId);
        const history = (await fetch('/history', 121)) as IHistoryFile;
        return {
          ...history,
          activities: [
            ...history.activities,
            {
              id: 7,
              tick: 2_000_010,
              frameId: 121,
              blockNumber: 24_005,
              type: BotActivityType.BidReceived,
              data: {
                bidderAddress: '5Short',
                bidPosition: 9,
                microgonsPerSeat: 55_000_000n,
              },
            },
            {
              id: 8,
              tick: 2_000_010,
              frameId: 121,
              blockNumber: 24_005,
              type: BotActivityType.BidReceived,
              data: {
                bidderAddress: '5SyntheticCompetitor2',
                previousBidPosition: 9,
                microgonsPerSeat: 52_000_000n,
              },
            },
          ],
        };
      }) as typeof client.fetch);
      bot.state!.winningBids.at(-1)!.microgonsPerSeat = 55_000_000n;
      bot.state!.winningBids.at(-1)!.address = '5Short';
      bot.state!.botLastActiveBlockNumber = 24_005;
    });
    await expect
      .poll(() => overlay.getByRole('alert').innerText(), { timeout: 10_000 })
      .toContain('Synthetic block timestamp unavailable');
    expect(await rows.count()).toBe(3);
    expect(await rows.first().locator('td').first().innerText()).toBe('Aug 15, 2026 6:56:00 AM');
    await overlay.getByRole('button', { name: 'Retry' }).click();
    await expect.poll(() => rows.count()).toBe(4);
    await expect.poll(() => overlay.getByRole('alert').count()).toBe(0);
    expect(await rows.first().innerText()).toMatch(/Aug 15, 2026 7:01:00 AM\s+5Short\s+₳55\.00\s+\+\s*₳3\.00/);
    expect(await latestAccount.getAttribute('title')).toBe('5Short');
    expect(await page.getByTestId('MiningDashboard.lowestBid').innerText()).toBe('₳55.00');

    await page.evaluate(() => {
      const fixture = window.miningPriceHistoryFixture;
      const fetch = (fixture.client.fetch as Mock<typeof fixture.client.fetch>).getMockImplementation()!;
      (fixture.client.fetch as Mock<typeof fixture.client.fetch>).mockImplementation((async (
        method: IBotApiMethod,
        frameId: number,
      ) => {
        if (method !== '/history') return fetch(method, frameId);
        if (frameId === 122) return { activities: [] };
        return new Promise<IHistoryFile>(resolve => {
          fixture.releaseHistory = async () => resolve((await fetch('/history', 121)) as IHistoryFile);
        });
      }) as typeof fixture.client.fetch);
    });
    await expect
      .poll(() => page.evaluate(() => Boolean(window.miningPriceHistoryFixture.releaseHistory)), { timeout: 10_000 })
      .toBe(true);
    await page.evaluate(() => {
      const { bot, seats } = window.miningPriceHistoryFixture;
      seats.latestFrameId = 121;
      bot.state!.currentFrameId = 121;
      bot.state!.winningBids = [];
      bot.state!.botLastActiveBlockNumber = 24_006;
    });
    await expect.poll(() => overlay.innerText()).toContain('No price changes have been recorded for this frame yet.');
    await page.evaluate(() => window.miningPriceHistoryFixture.releaseHistory!());
    expect(await overlay.getByRole('table').count()).toBe(0);
    await overlay.getByRole('button').click();
    await overlay.waitFor({ state: 'hidden' });
  }, 60_000);

  it('opens seat revenue and expected returns without editing settings and follows live estimates', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-overview--current-value&viewMode=story`, { timeout: 30_000 });
    const valueOverlay = page.getByTestId('MiningSeatValueOverlay');
    await valueOverlay.waitFor({ timeout: 30_000 });
    await valueOverlay.press('Escape');
    await valueOverlay.waitFor({ state: 'hidden' });
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBot } = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const { getBiddingCalculator } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const { bot, calculator, config } = (window.miningSeatValueFixture = {
        bot: getBot(),
        calculator: getBiddingCalculator(),
        config: getConfig(),
      });
      calculator.data.microgonsToMineThisSeat = 1_100_000n;
      calculator.data.micronotsToMineThisSeat = 2_000_000n;
      calculator.data.microgonExchangeRateTo.ARGNOT = 3_000_000n;
      Object.assign(config.biddingRules, { argonCirculationGrowthPctMin: 0, argonotPriceChangePctMin: 0 });
      bot.state!.maximumBidMicrogonsPerSeat = 2_000_000n;
    });
    // One seat earns 1.10 ARGN plus 2 ARGNOT valued at 3 ARGN each, before bidding costs.
    const currentValue = page.getByTestId('MiningDashboard.currentValue');
    await expect.poll(() => currentValue.innerText()).toBe('₳7.10');
    const biddingRulesBefore = await page.evaluate(() => ({ ...window.miningSeatValueFixture.config.biddingRules }));
    const valueButton = page.getByRole('button', { name: 'View estimated revenue per mining seat' });
    await valueButton.focus();
    await valueButton.press('Enter');
    await page.getByRole('dialog', { name: 'Estimated Value', exact: true }).waitFor();
    expect(await valueOverlay.getByTestId('MiningConfig.totalRevenue').innerText()).toBe('₳7.10');
    expect(await valueOverlay.getByText('1.10 ARGN', { exact: true }).count()).toBe(1);
    expect(await valueOverlay.getByText('2.00 ARGNOT', { exact: true }).count()).toBe(1);
    expect(await valueOverlay.getByText('₳6.00', { exact: true }).count()).toBe(1);
    expect(await valueOverlay.getByText('Minting From Growth In Circulation', { exact: true }).count()).toBe(1);
    expect(await valueOverlay.getByText('10-Day Return', { exact: true }).count()).toBe(0);
    expect(await valueOverlay.locator('input').count()).toBe(0);
    await valueOverlay.press('Escape');
    await valueOverlay.waitFor({ state: 'hidden' });

    await valueButton.click();
    await expect.poll(() => valueOverlay.getByTestId('MiningConfig.totalRevenue').innerText()).toBe('₳7.10');
    await page.evaluate(() => {
      const { bot, calculator } = window.miningSeatValueFixture;
      calculator.data.microgonExchangeRateTo.ARGNOT = 4_000_000n;
      bot.state!.maximumBidMicrogonsPerSeat = 5_000_000n;
    });
    await expect.poll(() => currentValue.innerText()).toBe('₳9.10');
    await expect.poll(() => valueOverlay.getByTestId('MiningConfig.totalRevenue').innerText()).toBe('₳9.10');
    expect(await valueOverlay.getByText('₳8.00', { exact: true }).count()).toBe(1);
    await valueOverlay.getByRole('button').click();
    await valueOverlay.waitFor({ state: 'hidden' });

    await page.evaluate(() => {
      const { bot, calculator } = window.miningSeatValueFixture;
      calculator.data.micronotsToMineThisSeat = 0n;
      calculator.data.currentMicronotsForBid = 0n;
      calculator.data.allowedBidIncrementMicrogons = 10_000n;
      bot.state!.winningBids = [
        {
          address: '5SyntheticLowestBid',
          bidPosition: 0,
          microgonsPerSeat: 800_000n,
          fundedMaxMicrogonsPerSeat: 890_000n,
        },
      ];
    });
    // Rewards 1.10 minus bid 0.90 and fee 0.10 gives 10% over ten financial days:
    // simple annualization is 365%; compounding over 36.5 periods is about 3,142%.
    const returnButton = page.getByRole('button', { name: 'View expected return per mining seat' });
    await returnButton.focus();
    await returnButton.press('Enter');
    await page.getByRole('dialog', { name: 'Estimated Return', exact: true }).waitFor();
    expect(await valueOverlay.getByTestId('MiningConfig.totalRevenue').innerText()).toBe('₳1.10');
    expect(await valueOverlay.getByText('Base Rewards', { exact: true }).count()).toBe(1);
    expect(await valueOverlay.getByText('Minting From Growth In Circulation', { exact: true }).count()).toBe(1);
    expect(await valueOverlay.getByText('10-Day Return', { exact: true }).count()).toBe(1);
    expect(await valueOverlay.locator('dt').allTextContents()).toEqual([
      'Current Price',
      '10-Day Return',
      'APR',
      'APY',
    ]);
    const price = valueOverlay.getByTestId('MiningSeatValueOverlay.currentPrice');
    const tenDayReturn = valueOverlay.getByTestId('MiningSeatValueOverlay.tenDayReturn');
    const apr = valueOverlay.getByTestId('MiningSeatValueOverlay.apr');
    const apy = valueOverlay.getByTestId('MiningSeatValueOverlay.apy');
    await expect.poll(() => tenDayReturn.innerText()).toBe('10%');
    expect(await price.innerText()).toBe('₳0.90');
    expect(await apr.innerText()).toBe('365%');
    expect(await apy.innerText()).toBe('3,142%');

    await page.evaluate(() => {
      window.miningSeatValueFixture.bot.state!.winningBids = [];
    });
    await expect.poll(() => tenDayReturn.innerText()).toBe('--');
    expect(await price.innerText()).toBe('--');
    expect(await apr.innerText()).toBe('--');
    expect(await apy.innerText()).toBe('--');
    expect(await valueOverlay.getByTestId('MiningConfig.totalRevenue').innerText()).toBe('₳1.10');
    expect(await valueOverlay.innerText()).toContain('Expected return is unavailable');

    await page.evaluate(() => {
      window.miningSeatValueFixture.bot.state!.winningBids = [
        {
          address: '5SyntheticLowestBid',
          bidPosition: 0,
          microgonsPerSeat: 900_000n,
          fundedMaxMicrogonsPerSeat: 990_000n,
        },
      ];
    });
    await expect.poll(() => tenDayReturn.innerText()).toBe('0%');
    expect(await price.innerText()).toBe('₳1.00');
    expect(await apr.innerText()).toBe('0%');
    expect(await apy.innerText()).toBe('0%');
    await page.evaluate(() => {
      window.miningSeatValueFixture.bot.state!.winningBids[0].microgonsPerSeat = 0n;
      window.miningSeatValueFixture.bot.state!.winningBids[0].subAccountIndex = 0;
    });
    await expect.poll(() => price.innerText()).toBe('₳0.00');
    await valueOverlay.press('Escape');
    await valueOverlay.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => ({ ...window.miningSeatValueFixture.config.biddingRules }))).toEqual(
      biddingRulesBefore,
    );
  });

  it('estimates at the next valid bid without an owned bid and follows funded ranges and ownership changes', async () => {
    await page.evaluate(() => {
      const { bot, calculator } = window.miningDashboardFixture;
      calculator.data.allowedBidIncrementMicrogons = 10_000n;
      bot.state!.winningBids = [
        {
          address: '5SyntheticHigherBid',
          microgonsPerSeat: 1_500_000n,
          fundedMaxMicrogonsPerSeat: 1_800_000n,
        },
        {
          address: '5SyntheticLowestBid',
          microgonsPerSeat: 800_000n,
          fundedMaxMicrogonsPerSeat: 890_000n,
        },
      ];
    });
    const expectedReturn = page.getByTestId('MiningDashboard.expectedReturn');
    const currentPrice = page.getByTestId('MiningDashboard.lowestBid');
    // A funded ceiling of 0.89 requires 0.90. Rewards 1.10 minus that bid and fee 0.10 gives 10%.
    await expect.poll(() => currentPrice.innerText()).toBe('₳0.90');
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^10% in 10 days\s+·\s+3,142% APY$/);

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[1].fundedMaxMicrogonsPerSeat = 990_000n;
    });
    await expect.poll(() => currentPrice.innerText()).toBe('₳1.00');
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^0% in 10 days\s+·\s+0% APY$/);
    expect(await page.evaluate(() => window.miningDashboardFixture.bot.state!.maximumBidMicrogonsPerSeat)).toBe(
      1_900_000n,
    );
    expect(await page.getByTestId('MiningDashboard.submittedBid').innerText()).toBe('₳0.00 TO ₳1.90');

    await page.evaluate(() => {
      const { calculator } = window.miningDashboardFixture;
      calculator.data.allowedBidIncrementMicrogons = 20_000n;
      for (const [callback] of (calculator.onLoad as Mock<BiddingCalculator['onLoad']>).mock.calls) callback();
    });
    await expect.poll(() => currentPrice.innerText()).toBe('₳1.01');
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^-0\.9% in 10 days\b/);
    await page.evaluate(() => {
      const { calculator } = window.miningDashboardFixture;
      calculator.data.allowedBidIncrementMicrogons = 10_000n;
      for (const [callback] of (calculator.onLoad as Mock<BiddingCalculator['onLoad']>).mock.calls) callback();
    });
    await expect.poll(() => currentPrice.innerText()).toBe('₳1.00');

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[0].subAccountIndex = 0;
    });
    await expect.poll(() => currentPrice.innerText()).toBe('₳0.80');
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^22\.2% in 10 days\b/);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[0].subAccountIndex = undefined;
    });
    await expect.poll(() => currentPrice.innerText()).toBe('₳1.00');
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^0% in 10 days\s+·\s+0% APY$/);

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[1].fundedMaxMicrogonsPerSeat = undefined;
    });
    await expect.poll(() => currentPrice.innerText()).toBe('--');
    await expect.poll(() => expectedReturn.innerText()).toBe('--');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[1].fundedMaxMicrogonsPerSeat = 990_000n;
    });
    await expect.poll(() => currentPrice.innerText()).toBe('₳1.00');
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^0% in 10 days\s+·\s+0% APY$/);
  });

  it('distinguishes zero, a price rounded to zero, and missing bids with an owned bid, then resumes without remounting', async () => {
    const expectedReturn = page.getByTestId('MiningDashboard.expectedReturn');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[0].subAccountIndex = 0;
      window.miningDashboardFixture.bot.state!.winningBids[1].microgonsPerSeat = 0n;
    });
    // A zero bid still costs the real calculator's default 0.10 transaction fee.
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^1,000% in 10 days\b/);
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[1].microgonsPerSeat = 1_000n;
    });
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^989% in 10 days\b/);
    expect(await page.getByTestId('MiningDashboard.lowestBid').innerText()).toContain('0.00');

    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids[1].microgonsPerSeat = undefined;
    });
    await expect.poll(() => expectedReturn.innerText()).toBe('--');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids = [];
    });
    await expect.poll(() => expectedReturn.innerText()).toBe('--');
    await page.evaluate(() => {
      window.miningDashboardFixture.bot.state!.winningBids = [
        { address: '5SyntheticNewLowestBid', bidPosition: 0, subAccountIndex: 0, microgonsPerSeat: 900_000n },
      ];
    });
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^10% in 10 days\s+·\s+3,142% APY$/);
  });

  it('uses the current frame detail when the live bot state is unavailable', async () => {
    await page.evaluate(async () => {
      const { bot, seats, blockWatch, wallets } = window.miningDashboardFixture;
      const client = await bot.getClient();
      const fetch = client.fetch.bind(client);
      const api = {
        queryMulti: async (calls: (() => unknown)[]) => Promise.all(calls.map(query => query())),
        consts: { balances: { existentialDeposit: 10_000n }, miningSlot: { bidIncrements: 10_000n } },
        query: {
          ticks: { currentTick: async () => blockWatch.bestBlockHeader.tick },
          miningSlot: {
            nextFrameId: async () => 121,
            nextCohortSize: async () => 144,
            minersByCohort: { entries: async () => [] },
            bidsForNextSlotCohort: async () => [
              {
                accountId: '5SyntheticOurBid1',
                externalFundingAccount: wallets.miningBotWallet.address,
                startingFrameId: 121,
                bid: 1_400_000n,
                argonots: 0n,
                bidAtTick: 2_000_000,
              },
              {
                accountId: '5SyntheticFrameBid',
                externalFundingAccount: null,
                startingFrameId: 121,
                bid: 1_000_000n,
                argonots: 0n,
                bidAtTick: 2_000_000,
              },
            ],
            standingBids: { multi: async () => [{ max: 5_000_000n }, null] },
            historicalBidsPerSlot: async () => [{ bidsCount: 2 }],
            frameRewardTicksRemaining: async () => 10,
            miningConfig: async () => ({ ticksBeforeBidEndForVrfClose: 2 }),
          },
          system: {
            account: {
              multi: async () => [
                { providers: 1, data: { free: 500_000n, reserved: 0n, frozen: 0n } },
                { providers: 1, data: { free: 500_000n, reserved: 0n, frozen: 0n } },
              ],
            },
          },
        },
      };
      const chainClient = { at: async () => api };
      blockWatch.clients = {
        archiveClientPromise: Promise.resolve(chainClient),
      } as unknown as BlockWatch['clients'];
      client.fetch = (async (...args) => {
        if (args[0] !== '/mining-frame') return fetch(...args);
        const result = await fetch('/mining-frame', args[1] as number);
        return {
          ...result,
          winningBids: [
            {
              address: '5SyntheticOurBid1',
              bidPosition: 0,
              microgonsPerSeat: 1_400_000n,
            },
            { address: '5SyntheticFrameBid', bidPosition: 1, microgonsPerSeat: 1_000_000n },
          ],
        };
      }) as typeof client.fetch;
      bot.getClient = async () => client;
      bot.state!.currentFrameId = seats.latestFrameId - 1;
      seats.financialRevision += 1;
    });
    await expect.poll(() => page.getByTestId('MiningDashboard.lowestBid').innerText()).toContain('1.00');
    expect(await page.getByTestId('MiningDashboard.winningBids').innerText()).toBe('1');
    expect(await page.getByTestId('MiningDashboard.bidStatus').innerText()).toBe('Your Current Bid Range');
    await expect.poll(() => page.getByTestId('MiningDashboard.submittedBid').innerText()).toBe('₳1.40 TO ₳1.89');
    await page.evaluate(() => document.querySelector('main')!.removeAttribute('inert'));
    await page.getByRole('button', { name: "Set today's high bid", exact: true }).click({ trial: true });
    await expect
      .poll(() => page.getByTestId('MiningDashboard.expectedReturn').innerText())
      .toMatch(/^0% in 10 days\s+·\s+0% APY$/);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { bot, calculator } = window.miningDashboardFixture;
      calculator.data.microgonsToMineThisSeat = 2_100_000n;
      bot.loadServerConfig = async () => undefined;
      emitter.emit('openBotEditOverlay');
    });
    const target = page
      .locator('.BotEditOverlay')
      .getByTestId('MiningConfig.minimumTenDayReturn')
      .getByTestId('input-number');
    await expect.poll(() => target.innerText()).toBe('50');
    expect(await page.evaluate(() => window.miningDashboardFixture.config.biddingRules.minimumTenDayReturnPct)).toBe(
      50,
    );
  });

  it('withholds an older frame estimate until calculator data for the new frame arrives', async () => {
    await page.evaluate(() => {
      const bids = window.miningDashboardFixture.bot.state!.winningBids;
      bids[0].fundedMaxMicrogonsPerSeat = 1_500_000n;
      bids[1].microgonsPerSeat = 800_000n;
      bids[1].fundedMaxMicrogonsPerSeat = 899_000n;
    });
    const expectedReturn = page.getByTestId('MiningDashboard.expectedReturn');
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^10% in 10 days\s+·\s+3,142% APY$/);
    await page.evaluate(() => {
      const { bot, seats } = window.miningDashboardFixture;
      seats.latestFrameId = 121;
      bot.state!.currentFrameId = 121;
      bot.state!.winningBids[1].fundedMaxMicrogonsPerSeat = 999_000n;
    });
    await expect.poll(() => expectedReturn.innerText()).toContain('Unavailable');
    await page.evaluate(() => {
      const { calculator } = window.miningDashboardFixture;
      calculator.data.loadingFrameId = 121;
      calculator.data.loadedFrameIdPromise = Promise.resolve(121);
      for (const [callback] of (calculator.onLoad as Mock<BiddingCalculator['onLoad']>).mock.calls) callback();
    });
    await expect.poll(() => expectedReturn.innerText()).toMatch(/^0% in 10 days\s+·\s+0% APY$/);
  });
});
