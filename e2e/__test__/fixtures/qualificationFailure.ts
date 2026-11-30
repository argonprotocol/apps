import { mkdirSync, writeFileSync } from 'node:fs';
import Path from 'node:path';
import type { AccountReviewResult } from '../../local-mainnet/LocalMainnetReview.ts';

const directory = process.argv[2];
if (!directory) throw new Error('A qualification output directory is required');

const error = new Error('Synthetic qualification assertion failed: expected a complete return after recovery', {
  cause: new Error('Synthetic underlying recovery failure'),
});
const result: AccountReviewResult = {
  label: 'synthetic-diagnostic-scenario',
  status: 'failed',
  stage: 'repeated recovery: account validation',
  error: error.message,
  durationMs: 0,
};

const reviewDirectory = Path.join(directory, 'review');
mkdirSync(reviewDirectory, { recursive: true });
writeFileSync(Path.join(reviewDirectory, 'account-results.json'), `${JSON.stringify([result], null, 2)}\n`);

console.error(error);
process.exitCode = 1;
