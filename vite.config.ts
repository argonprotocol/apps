import { defineConfig, loadEnv, normalizePath, type OutputOptions, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import svgLoader from 'vite-svg-loader';
import wasm from 'vite-plugin-wasm';
import vitePluginTopLevelAwait from 'vite-plugin-top-level-await';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { createDataTestIdNodeTransform } from './e2e/scripts/testIdNaming.mjs';
import { isPortAvailable } from './scripts/utils.ts';

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const require = createRequire(__filename);
const ALLOWED_DRIVER_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

const DEFAULT_PORT = '1420';

function shouldIgnoreWatchedPath(path: string): boolean {
  const watchedPath = path.replace(/\\/g, '/');
  const normalizedPath = watchedPath.startsWith('/') ? watchedPath : `/${watchedPath}`;
  const isSrcTauriPath = normalizedPath.includes('/src-tauri/') || normalizedPath.endsWith('/src-tauri');
  const isQualificationBuildPath =
    normalizedPath.includes('/.qualification-build/') || normalizedPath.endsWith('/.qualification-build');
  const isUniswapE2ePath =
    normalizedPath.includes('/e2e/argon/uniswap/') || normalizedPath.endsWith('/e2e/argon/uniswap');

  if (isSrcTauriPath || isQualificationBuildPath) return true;
  if (!normalizedPath.includes('/e2e/')) return false;

  return !isUniswapE2ePath;
}

function getValidatedDriverWs(rawDriverWs: string | undefined): string | null {
  const trimmed = rawDriverWs?.trim();
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch (error: any) {
    throw new Error(`⚠️ ARGON_DRIVER_WS is not a valid URL (${error.message})`);
  }

  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error(`⚠️ ARGON_DRIVER_WS must use ws:// or wss://`);
  }
  if (!ALLOWED_DRIVER_HOSTS.has(url.hostname)) {
    throw new Error(`⚠️ ARGON_DRIVER_WS host must be localhost, 127.0.0.1, or ::1`);
  }

  const session = url.searchParams.get('session')?.trim();
  if (!session) {
    throw new Error(`⚠️ ARGON_DRIVER_WS must include query param 'session'`);
  }

  return url.toString();
}

// https://vitejs.dev/config/
export default defineConfig(async ({ mode }) => {
  mode = process.env.NODE_ENV || 'development';

  const envFile = loadEnv(mode, process.cwd(), '');
  const host = envFile.TAURI_DEV_HOST;
  const isStorybook = process.env.STORYBOOK === 'true';

  const instance = (process.env.ARGON_APP_INSTANCE || '').split(':');
  const instancePort = parseInt(instance[1] || DEFAULT_PORT, 10);

  if (envFile.ARGON_APP_INSTANCE && envFile.ARGON_APP_INSTANCE !== process.env.ARGON_APP_INSTANCE) {
    throw new Error(`⚠️ ARGON_APP_INSTANCE must be set on the command line not from inside a .env file`);
  }

  // Storybook loads this config for its preview but manages its own server port.
  if (!isStorybook) {
    const portAvailable = await isPortAvailable(instancePort);
    if (!portAvailable) {
      throw new Error(`⚠️ Port ${instancePort} is already in use. The server may fail to start.`);
    }
  }

  const driverWs = getValidatedDriverWs(process.env.ARGON_DRIVER_WS);
  const e2eDialogsPath = normalizePath(resolve(__dirname, 'src-vue/e2e/nativeDialogs.ts'));
  const disableHmr = !!driverWs && ['1', 'true'].includes(process.env.CI?.trim().toLowerCase() ?? '');

  return {
    resolve: {
      alias: {
        '@argonprotocol/bitcoin': require.resolve('@argonprotocol/bitcoin/browser'),
        buffer: require.resolve('buffer/'),
        events: require.resolve('events/'),
      },
    },
    optimizeDeps: {
      include: ['@ngraveio/bc-ur'],
      exclude: driverWs ? ['@tauri-apps/plugin-dialog'] : [],
    },
    plugins: [
      {
        name: 'e2e-native-dialogs',
        apply: 'serve',
        enforce: 'pre',
        resolveId(id, importer) {
          if (!driverWs || id !== '@tauri-apps/plugin-dialog' || importer === e2eDialogsPath) return;
          return e2eDialogsPath;
        },
      },
      wasm(),
      !isStorybook && reloadApplicationState(),
      !isStorybook && vitePluginTopLevelAwait(),
      vue({
        features: isStorybook ? { componentIdGenerator: 'filepath' } : undefined,
        template: {
          compilerOptions: {
            nodeTransforms: [
              (() => {
                return createDataTestIdNodeTransform();
              })(),
            ],
          },
        },
      }),
      tailwindcss(),
      svgLoader({
        svgoConfig: {
          multipass: true,
          plugins: [
            {
              name: 'preset-default',
              params: {
                overrides: {
                  removeViewBox: false,
                },
              },
            },
          ],
        },
      }),
      ensureSourceMapComments(),
    ],
    build: {
      rollupOptions: {
        input: {
          main: resolve(__dirname, 'index.html'),
        },
      },
      sourcemap: true,
    },
    // Define environment variables for the frontend
    define: {
      'process.env': {},
      global: 'globalThis',
      __ARGON_DRIVER_WS__: JSON.stringify(driverWs ?? ''),
      __ARGON_E2E_AUTO_ENABLE_OPERATIONS__: process.env.ARGON_E2E_AUTO_ENABLE_OPERATIONS !== '0',
      __ARGON_E2E_SCREENSHOT_MODE__: JSON.stringify(process.env.E2E_SCREENSHOT_MODE?.trim() ?? ''),
    },
    // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
    //
    // 1. prevent vite from obscuring rust errors
    clearScreen: false,
    // 2. tauri expects a fixed port, fail if that port is not available
    server: {
      port: instancePort,
      strictPort: true,
      host: host || false,
      hmr: disableHmr
        ? false
        : host
          ? {
              protocol: 'ws',
              host,
              port: instancePort + 1,
            }
          : undefined,
      watch: {
        // 3. Ignore Rust/build checkouts and non-uniswap e2e files.
        ignored: shouldIgnoreWatchedPath,
      },
    },
  };
});

function ensureSourceMapComments(): Plugin {
  return {
    name: 'ensure-source-map-comments',
    apply: 'build',
    async writeBundle(outputOptions, bundle) {
      const outputDir = getOutputDir(outputOptions);
      if (!outputDir) return;

      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk' || !output.fileName.endsWith('.js')) continue;

        const filePath = resolve(outputDir, output.fileName);
        const sourceMapPath = `${filePath}.map`;
        const sourceMapComment = `//# sourceMappingURL=${basename(output.fileName)}.map`;

        let code: string;
        try {
          code = await readFile(filePath, 'utf8');
          await readFile(sourceMapPath, 'utf8');
        } catch {
          continue;
        }

        if (code.includes('sourceMappingURL=')) continue;

        await writeFile(filePath, `${code}\n${sourceMapComment}\n`);
      }
    },
  };
}

function getOutputDir(outputOptions: OutputOptions): string | undefined {
  if (outputOptions.dir) return outputOptions.dir;

  const outputFile = outputOptions.file;
  if (!outputFile) return undefined;

  return dirname(outputFile);
}

/** Domain singletons and their subscriptions must restart in the same browser context. */
export function reloadApplicationState(): Plugin {
  return {
    name: 'reload-application-state',
    apply: 'serve',
    hotUpdate({ file, modules, timestamp }) {
      if (this.environment.name !== 'client') return;
      const path = file.replace(/\\/g, '/');
      const isStateModule =
        /\/src-vue\/(?:stores|lib|emitters)\/.*\.ts$/.test(path) || /\/core\/src\/.*\.ts$/.test(path);
      if (!isStateModule || modules.length === 0) return;

      const invalidated = new Set<(typeof modules)[number]>();
      for (const module of modules) {
        this.environment.moduleGraph.invalidateModule(module, invalidated, timestamp, true);
      }
      this.environment.hot.send({ type: 'full-reload' });
      return [];
    },
  };
}
