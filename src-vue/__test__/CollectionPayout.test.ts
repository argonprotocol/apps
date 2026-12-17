import { expect, it } from 'vitest';
import {
  emptyCollectAmounts,
  type AccountCommitmentReady,
  type AccountCommitmentSnapshot,
  type AccountEarnings,
} from '@argonprotocol/apps-core';
import { projectCollectionPayout } from '../lib/financials/CollectionEarnings.ts';

const primary: AccountCommitmentReady = {
  status: 'ready',
  account: 'primary',
  defaultAccount: 'primary',
  frameId: 50,
  hasEnrolled: false,
  currentTerms: null,
  rewardShareParts: 10_000,
  baseRewardShareParts: 10_000,
  circulationAtFrameStart: 2_000_000n * 1_000_000n,
  programExitCirculation: 1_000_000_000_000n * 1_000_000n,
  maxNoticeFrames: 365,
  netExternalInvestmentInMicrogons: 1_000_000_000n,
  reservedWithdrawableValueInMicrogons: 0n,
  notices: [],
  held: { Argon: { total: 0n, eligible: 0n }, Argonot: { total: 0n, eligible: 0n } },
};
const fullTerms = { noticeFrames: 365, exitCirculation: primary.programExitCirculation };
const commitments = new Map<string, AccountCommitmentSnapshot>([
  ['primary', primary],
  ['linked', { ...primary, account: 'linked' }],
  ['standalone', { ...primary, account: 'standalone', defaultAccount: 'standalone' }],
]);
const accountEarnings: AccountEarnings[] = [
  { account: 'primary', amounts: { ...emptyCollectAmounts(), bondEarnings: 100n } },
  { account: 'linked', amounts: { ...emptyCollectAmounts(), miningEarnings: 200n } },
  { account: 'standalone', amounts: { ...emptyCollectAmounts(), bondEarnings: 500n } },
].map(({ account, amounts }) => ({
  account,
  available: { ...amounts, miningEarnings: amounts.miningEarnings + (account === 'linked' ? 100n : 0n) },
  collected: emptyCollectAmounts(),
  earningsStartFrame: 1,
  hasMoreIndexedEarnings: false,
  hasPoolPositions: false,
  canSettlePoolEarnings: false,
  collectionEstimateBasis: {
    settledGross: amounts,
    withheldToDate: emptyCollectAmounts(),
    pendingBidCostRecovery: { ...emptyCollectAmounts(), miningEarnings: account === 'linked' ? 100n : 0n },
    partialReasons: [],
  },
}));
const payments = accountEarnings.map(earnings => ({
  account: earnings.account,
  amounts: earnings.available,
  blockTime: new Date('2026-01-01T00:00:00Z'),
  frameId: 50,
}));

it('updates only the selected financial group and excludes bid recovery from the collectable payout', () => {
  const current = projectCollectionPayout({ payments, accountEarnings, commitments })!;
  expect(current.amounts).toMatchObject({ bondEarnings: 6n, miningEarnings: 2n });
  expect(current.rewardShareParts).toBe(10_000);
  expect(current.hasWithholding).toBe(true);

  const selected = projectCollectionPayout({
    payments,
    accountEarnings,
    commitments,
    selection: { account: 'primary', terms: fullTerms },
  })!;
  expect(selected.amounts).toMatchObject({ bondEarnings: 105n, miningEarnings: 200n });
  expect(selected.rewardShareParts).toBe(381_250);
  expect(selected.payments.find(payment => payment.account === 'standalone')!.amounts.bondEarnings).toBe(5n);
  expect(selected.potential.amounts).toMatchObject({ bondEarnings: 600n, miningEarnings: 200n });
  expect(selected.potential.payments.find(payment => payment.account === 'linked')!.amounts.miningEarnings).toBe(200n);
  expect(accountEarnings[1].available.miningEarnings).toBe(300n);
});

it('warns about forfeiting unsettled earnings even when the settled payout is zero, but not at full commitment', () => {
  const earnings: AccountEarnings = {
    ...accountEarnings[0],
    available: emptyCollectAmounts(),
    collectionEstimateBasis: {
      ...accountEarnings[0].collectionEstimateBasis,
      settledGross: emptyCollectAmounts(),
      partialReasons: ['pending-pool-settlement'],
    },
    hasPoolPositions: true,
    canSettlePoolEarnings: true,
  };
  const input = {
    payments: [{ ...payments[0], amounts: earnings.available }],
    accountEarnings: [earnings],
    commitments,
  };
  expect(projectCollectionPayout(input)?.hasWithholding).toBe(true);
  expect(
    projectCollectionPayout({
      ...input,
      selection: { account: 'primary', terms: fullTerms },
    })?.hasWithholding,
  ).toBe(false);
});

it('continues displaying the effective payout while a term reduction is serving notice', () => {
  const enrolled = new Map(commitments);
  for (const account of ['primary', 'linked']) {
    enrolled.set(account, {
      ...primary,
      account,
      hasEnrolled: true,
      currentTerms: fullTerms,
      rewardShareParts: 1_000_000,
    });
  }
  const selected = projectCollectionPayout({
    payments,
    accountEarnings,
    commitments: enrolled,
    selection: { account: 'primary', terms: { ...fullTerms, noticeFrames: 30 } },
  })!;
  expect(selected.amounts).toMatchObject({ bondEarnings: 105n, miningEarnings: 200n });
});

it('models the reduced future payout for linked wallets while leaving unrelated wallets at their own share', () => {
  const enrolled = new Map(commitments);
  for (const account of ['primary', 'linked']) {
    enrolled.set(account, {
      ...primary,
      account,
      hasEnrolled: true,
      currentTerms: fullTerms,
      rewardShareParts: 1_000_000,
    });
  }
  const input = {
    payments,
    accountEarnings,
    commitments: enrolled,
    selection: { account: 'primary', terms: { ...fullTerms, noticeFrames: 30 } },
  };

  const halfway = projectCollectionPayout({ ...input, framesFromNow: 167 })!;
  expect(halfway.amounts).toMatchObject({ bondEarnings: 59n, miningEarnings: 108n });
  expect(halfway.rewardShareParts).toBe(208_750);

  const reduced = projectCollectionPayout({ ...input, framesFromNow: 335 })!;
  expect(reduced.amounts).toMatchObject({ bondEarnings: 13n, miningEarnings: 16n });
  expect(reduced.rewardShareParts).toBe(36_250);
  expect(reduced.payments.find(payment => payment.account === 'standalone')!.amounts.bondEarnings).toBe(5n);
  expect((enrolled.get('primary') as AccountCommitmentReady).currentTerms).toEqual(fullTerms);
});

it('leaves the batch payout unavailable when a wallet history or commitment snapshot is missing', () => {
  const incomplete = new Map(commitments);
  incomplete.set('standalone', { status: 'history-incomplete', defaultAccount: 'standalone' });
  expect(projectCollectionPayout({ payments, accountEarnings, commitments: incomplete })).toBeUndefined();

  incomplete.delete('standalone');
  expect(projectCollectionPayout({ payments, accountEarnings, commitments: incomplete })).toBeUndefined();
});
