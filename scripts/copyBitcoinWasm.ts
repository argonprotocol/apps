import { copyFile, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function copyBitcoinWasm(outDir: string): Promise<void> {
  const packageDir = dirname(fileURLToPath(import.meta.resolve('@argonprotocol/bitcoin')));
  for (const name of await readdir(packageDir)) {
    if (name.endsWith('.wasm')) await copyFile(resolve(packageDir, name), resolve(outDir, name));
  }
}
