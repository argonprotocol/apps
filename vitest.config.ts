import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';
import vue from '@vitejs/plugin-vue';
import { configDefaults, defineConfig } from 'vitest/config';

const INTEGRATION_TEST_GLOB = '**/__test__/**/*.integration.test.ts';
const BROWSER_TEST_GLOB = '**/__test__/**/*.browser.test.ts';
const E2E_TEST_GLOB = 'e2e/__test__/**/*.e2e.test.ts';
const APP_SETUP_FILE = './vitest.setup.ts';
const dirname = path.dirname(fileURLToPath(import.meta.url));
const storybookScreenshotDir = process.env.STORYBOOK_SCREENSHOT_DIR
  ? path.resolve(dirname, process.env.STORYBOOK_SCREENSHOT_DIR)
  : undefined;

if (storybookScreenshotDir) fs.mkdirSync(storybookScreenshotDir, { recursive: true });

export default defineConfig({
  test: {
    retry: 1,
    reporters: process.env.GITHUB_ACTIONS ? ['dot', 'github-actions'] : ['dot'],
    maxWorkers: process.env.VITEST_MAX_WORKERS ?? '50%',
    disableConsoleIntercept: true,
    projects: [
      {
        extends: './vite.config.ts',
        plugins: [
          storybookTest({
            configDir: path.join(dirname, '.storybook'),
          }),
        ],
        test: {
          name: 'storybook',
          fileParallelism: false,
          maxWorkers: 1,
          setupFiles: storybookScreenshotDir ? ['./.storybook/visualTestSetup.ts'] : [],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright({ contextOptions: { viewport: { width: 1200, height: 900 } } }),
            instances: [{ browser: 'chromium' }],
            commands: storybookScreenshotDir
              ? {
                  captureStory: async (context, name: string) => {
                    const storyFrame = await context.frame();
                    await storyFrame.evaluate(() => {
                      (document.activeElement as HTMLElement | null)?.blur();
                      document.querySelectorAll('img').forEach(image => (image.loading = 'eager'));
                    });
                    await storyFrame.waitForFunction(
                      () => document.fonts.status === 'loaded' && [...document.images].every(image => image.complete),
                      undefined,
                      { timeout: 10_000 },
                    );
                    await storyFrame.evaluate(
                      () =>
                        new Promise<void>(resolve =>
                          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
                        ),
                    );
                    await storyFrame.locator('body').screenshot({
                      path: path.join(storybookScreenshotDir, `${name}.png`),
                      animations: 'disabled',
                      caret: 'hide',
                    });
                  },
                }
              : {},
          },
        },
      },
      {
        resolve: {
          alias: {
            'src-vue': path.join(dirname, 'src-vue'),
          },
        },
        test: {
          name: 'storybook-integration',
          include: [BROWSER_TEST_GLOB],
          setupFiles: APP_SETUP_FILE,
          testTimeout: 240_000,
          hookTimeout: 120_000,
          maxWorkers: 3,
          retry: 0,
          env: { ROUTER_URL: 'na' },
        },
      },
      {
        plugins: [vue({ template: { transformAssetUrls: { includeAbsolute: false } } })],
        resolve: {
          alias: {
            'vitest-environment-vue-client': path.join(dirname, 'src-vue/__test__/helpers/vueClientEnvironment.ts'),
          },
        },
        test: {
          name: 'src-vue',
          testTimeout: 30_000,
          hookTimeout: 30_000,
          include: ['src-vue/__test__/**/*.test.ts'],
          exclude: [INTEGRATION_TEST_GLOB, BROWSER_TEST_GLOB],
          setupFiles: APP_SETUP_FILE,
          // silent: false
        },
      },
      {
        test: {
          name: 'core',
          testTimeout: 240_000,
          hookTimeout: 120_000,
          include: ['core/__test__/**/*.test.ts'],
          exclude: [INTEGRATION_TEST_GLOB],
        },
      },
      {
        resolve: {
          alias: {
            'src-vue': path.join(dirname, 'src-vue'),
          },
        },
        test: {
          name: 'scripts',
          include: ['scripts/__test__/**/*.test.ts'],
          exclude: [INTEGRATION_TEST_GLOB],
        },
      },
      {
        test: {
          name: 'runtime-client',
          include: ['runtime-client/__test__/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'indexer',
          testTimeout: 240_000,
          hookTimeout: 120_000,
          include: ['indexer/__test__/**/*.test.ts'],
          exclude: [INTEGRATION_TEST_GLOB],
        },
      },
      {
        test: {
          name: 'bot',
          testTimeout: 240_000,
          hookTimeout: 120_000,
          include: ['bot/__test__/**/*.test.ts'],
          exclude: [INTEGRATION_TEST_GLOB],
          env: {
            ROUTER_URL: 'na',
          },
        },
      },
      {
        test: {
          name: 'router',
          testTimeout: 120_000,
          hookTimeout: 120_000,
          include: ['router/__test__/**/*.test.ts'],
          exclude: [INTEGRATION_TEST_GLOB],
        },
      },
      {
        test: {
          name: 'discord-verifier',
          testTimeout: 120_000,
          hookTimeout: 120_000,
          include: ['discord-verifier/__test__/**/*.test.ts'],
          exclude: [INTEGRATION_TEST_GLOB],
        },
      },
      {
        resolve: {
          alias: {
            'src-vue': path.join(dirname, 'src-vue'),
          },
        },
        test: {
          name: 'integration',
          tags: [
            {
              name: 'no-argon-network',
              description: 'Uses local data or an external transport without an Argon network.',
            },
            { name: 'isolated-argon-network', description: 'Controls protocol state on a dedicated Argon network.' },
            {
              name: 'exclusive-argon-network',
              description: 'Uses the shared chain exclusively with its price oracle stopped.',
              concurrent: false,
            },
            { name: 'mining-auction', description: 'Needs exclusive access to the shared mining auction.' },
          ],
          testTimeout: 240_000,
          hookTimeout: 120_000,
          include: [INTEGRATION_TEST_GLOB],
          exclude: configDefaults.exclude,
          globalSetup: './core/__test__/integration.globalSetup.ts',
          setupFiles: [APP_SETUP_FILE, './core/__test__/integration.setup.ts'],
          fileParallelism: process.env.FINANCIAL_HISTORY_REPLAY_CAPTURE !== '1',
          maxWorkers:
            process.env.FINANCIAL_HISTORY_REPLAY_CAPTURE === '1' ? 1 : (process.env.VITEST_INTEGRATION_WORKERS ?? 3),
          retry: 0,
          sequence: { concurrent: false, groupOrder: 1 },
          env: { ROUTER_URL: 'na' },
        },
      },
      {
        resolve: {
          alias: {
            'src-vue': path.join(dirname, 'src-vue'),
          },
        },
        test: {
          name: 'e2e',
          include: [E2E_TEST_GLOB],
          setupFiles: APP_SETUP_FILE,
          fileParallelism: false,
          maxWorkers: 1,
          sequence: {
            concurrent: false,
            groupOrder: 2,
            shuffle: false,
          },
          hookTimeout: 10 * 60_000,
          testTimeout: 45 * 60_000,
          env: {
            ARGON_E2E_HEADLESS: process.env.ARGON_E2E_HEADLESS ?? '1',
            CI: process.env.CI ?? '1',
            E2E_SCREENSHOT_MODE: process.env.E2E_SCREENSHOT_MODE ?? '',
            E2E_SCREENSHOT_DIR: process.env.E2E_SCREENSHOT_DIR ?? '',
            E2E_SCREENSHOT_SESSION: process.env.E2E_SCREENSHOT_SESSION ?? '',
          },
          server: { deps: { inline: ['@argonprotocol/apps-core'] } },
        },
      },
    ],
  },
});
