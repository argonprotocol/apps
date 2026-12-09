import { defineConfig } from 'tsup';
import { wasmLoader } from 'esbuild-plugin-wasm';
import { copyBitcoinWasm } from '../scripts/copyBitcoinWasm.ts';

const outDir = 'lib';

export default defineConfig({
  entry: ['src/index.ts'],
  dts: false,
  format: 'esm',
  target: 'node24',
  clean: true,
  outDir,
  onSuccess: () => copyBitcoinWasm(outDir),
  platform: 'node',
  sourcemap: true,
  treeshake: true,
  shims: false,
  splitting: false,
  removeNodeProtocol: false,
  noExternal: [/.*/],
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
