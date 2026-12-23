import express from 'express';
import os from 'node:os';
import { promises as Fs } from 'node:fs';
import { Keyring, type KeyringPair } from '@argonprotocol/mainchain';

export function onExit(fn: () => void | Promise<void>) {
  const handler = async () => {
    process.removeListener('SIGINT', handler);
    process.removeListener('SIGTERM', handler);
    await fn();
    process.exit(0);
  };

  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
}

export function requireEnv<K extends keyof (typeof process)['env']>(envVar: K): string {
  if (!process.env[envVar]) throw new Error(`process.env.${envVar} is required`);
  return process.env[envVar];
}

export function requireAll<T>(data: Partial<T>): T {
  for (const [key, value] of Object.entries(data)) {
    if (!value) throw new Error(`Required ${key}`);
  }
  return data as T;
}

export function jsonExt(data: any, response: express.Response) {
  const json = JSON.stringify(
    data,
    (_key, value) => {
      if (typeof value === 'bigint') {
        return `${value}n`;
      }
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return
      return value;
    },
    2,
  );
  response.status(200).type('application/json').send(json);
}

export type BotSigningOptions =
  | { watchOnly: true }
  | {
      watchOnly?: false;
      bidderKeypair: KeyringPair;
      bitcoinInitializerDelegateKeypair: KeyringPair;
      sessionMiniSecret: string;
    };

export async function loadBotSigningOptions(): Promise<BotSigningOptions> {
  if (process.env.BOT_WATCH_ONLY === 'true') return { watchOnly: true };

  return {
    bidderKeypair: await loadKeypair(requireEnv('BIDDER_KEYPAIR_PATH')),
    bitcoinInitializerDelegateKeypair: await loadKeypair(requireEnv('VAULT_DELEGATE_KEYPAIR_PATH')),
    sessionMiniSecret: requireEnv('SESSION_MINI_SECRET'),
  };
}

async function loadKeypair(path: string): Promise<KeyringPair> {
  const json = JSON.parse(await Fs.readFile(path.replace(/^~(?=[\\/]|$)/, os.homedir()), 'utf-8'));
  const pair = new Keyring().createFromJson(json);
  pair.decodePkcs8('');
  return pair;
}
