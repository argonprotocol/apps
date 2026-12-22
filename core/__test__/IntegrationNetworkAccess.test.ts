import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import { expect, it, vi, type aroundAll, type aroundEach, type ProvidedContext } from 'vitest';
import { NetworkConfig } from '../src/NetworkConfig.ts';
import { acquireIntegrationNetworkAccess } from './helpers/locks.ts';

const hooks = vi.hoisted(() => ({
  aroundAll: vi.fn<typeof aroundAll>(),
  aroundEach: vi.fn<typeof aroundEach>(),
  session: undefined as ProvidedContext['argonIntegrationSession'] | undefined,
}));

vi.mock('vitest', async importOriginal => ({
  ...(await importOriginal<typeof import('vitest')>()),
  aroundAll: hooks.aroundAll,
  aroundEach: hooks.aroundEach,
  inject: (key: keyof ProvidedContext) => {
    if (key === 'argonIntegrationSession') return hooks.session;
    if (key === 'argonIntegrationRunId') return 'network-access-regression';
  },
}));

vi.mock('./integrationNetwork.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('./integrationNetwork.ts')>()),
  startIntegrationNetwork: async () => ({ archiveUrl: 'ws://integration.invalid', networkConfigOverride: {} }),
}));

vi.mock('./helpers/mainchain.ts', () => ({
  getTestMainchainClient: async () => ({
    tx: { balances: { forceSetBalance: vi.fn() }, utility: { batchAll: vi.fn() } },
    disconnect: vi.fn(),
  }),
  sudoSubmitAndFinalize: async () => ({}),
}));

import './integration.setup.ts';

it('lets a waiting writer run between shared tests, including after a failed test, and gates suite teardown', async context => {
  const directory = await mkdtemp(Path.join(tmpdir(), 'integration-network-access-'));
  const readersDirectory = Path.join(directory, 'network-readers');
  hooks.session = {
    composeProjectName: 'network-access-regression',
    manifestPath: '',
    lockDirectory: directory,
    borrowed: false,
  };
  vi.spyOn(NetworkConfig, 'updateConfig').mockResolvedValue();
  vi.spyOn(NetworkConfig, 'setRuntimeOverride').mockImplementation(() => {});

  const runSuite = hooks.aroundAll.mock.calls[0][0];
  const runTest = hooks.aroundEach.mock.calls[0][0];
  const file = context.task.file;
  const releaseWriter = Promise.withResolvers<void>();
  const finishConcurrentTest = Promise.withResolvers<void>();
  let writer: Promise<void> | undefined;
  let teardownWriter: Promise<void> | undefined;
  let firstTest: Promise<unknown> | undefined;
  let concurrentTest: Promise<unknown> | undefined;
  const events: string[] = [];

  try {
    await runSuite(
      async () => {
        expect(await readdir(readersDirectory)).toHaveLength(1);
        const failure = new Error('shared test failed');
        let firstTestFinished = false;
        firstTest = Promise.resolve(
          runTest(
            async () => {
              events.push('first shared test');
              writer = acquireIntegrationNetworkAccess('exclusive', directory).then(async release => {
                try {
                  events.push('exclusive test');
                  await releaseWriter.promise;
                } finally {
                  await release();
                }
              });
              await vi.waitFor(() => expect(existsSync(Path.join(directory, 'network-exclusive'))).toBe(true));
              throw failure;
            },
            context,
            file,
          ),
        )
          .catch((error: unknown) => error)
          .finally(() => {
            firstTestFinished = true;
          });

        await vi.waitFor(() => expect(events).toContain('exclusive test'), 3_000);
        expect(firstTestFinished).toBe(false);
        expect(await readdir(readersDirectory)).toEqual([]);
        releaseWriter.resolve();
        await writer;
        expect(await firstTest).toBe(failure);
        expect(await readdir(readersDirectory)).toHaveLength(1);

        await runTest(
          async () => {
            events.push('second shared test');
          },
          context,
          file,
        );
        expect(events).toEqual(['first shared test', 'exclusive test', 'second shared test']);

        const concurrentContext = { ...context, task: { ...context.task, concurrent: true } };
        concurrentTest = Promise.resolve(
          runTest(
            async () => {
              await finishConcurrentTest.promise;
            },
            concurrentContext,
            file,
          ),
        );
        await runTest(
          async () => {
            teardownWriter = acquireIntegrationNetworkAccess('exclusive', directory).then(async release => {
              events.push('after suite teardown');
              await release();
            });
            await vi.waitFor(() => expect(existsSync(Path.join(directory, 'network-exclusive'))).toBe(true));
          },
          concurrentContext,
          file,
        );
        expect(events).not.toContain('after suite teardown');
        expect(await readdir(readersDirectory)).toHaveLength(1);
        finishConcurrentTest.resolve();
        await concurrentTest;
        expect(events).not.toContain('after suite teardown');
      },
      {},
      file,
    );

    await teardownWriter;
    expect(events.at(-1)).toBe('after suite teardown');
    expect(await readdir(readersDirectory)).toEqual([]);
  } finally {
    releaseWriter.resolve();
    finishConcurrentTest.resolve();
    await Promise.allSettled([writer, teardownWriter, firstTest, concurrentTest]);
    await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  }
});
