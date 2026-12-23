import { defineConfig } from 'tsup';
import { wasmLoader } from 'esbuild-plugin-wasm';
import { copyBitcoinWasm } from '../scripts/copyBitcoinWasm.ts';

const outDir = '../server/bot/src';

export default defineConfig({
  entry: ['src/index.ts'],
  dts: false,
  format: 'esm',
  target: 'esnext',
  clean: true,
  outDir,
  onSuccess: () => copyBitcoinWasm(outDir),
  platform: 'node',
  removeNodeProtocol: false,
  external: ['node:sqlite'],
  sourcemap: true,
  shims: false,
  splitting: false,
  treeshake: true,
  noExternal: [/.*/],
  loader: { '.sql': 'text' },
  esbuildOptions(o) {
    o.banner ??= {};
    o.banner.js =
      'import { createRequire as __createRequire } from "module"; const require = __createRequire(import.meta.url);';
  },
  esbuildPlugins: [
    wasmLoader({
      mode: 'deferred',
    }),
  ],
});
