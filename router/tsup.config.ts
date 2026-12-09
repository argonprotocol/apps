import { defineConfig } from 'tsup';
import { copyBitcoinWasm } from '../scripts/copyBitcoinWasm.ts';

const outDir = '../server/router/src';

export default defineConfig({
  entry: {
    index: 'server.ts',
  },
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
  esbuildOptions(o) {
    o.banner ??= {};
    o.banner.js =
      'import { createRequire as __createRequire } from "module"; const require = __createRequire(import.meta.url);';
  },
});
