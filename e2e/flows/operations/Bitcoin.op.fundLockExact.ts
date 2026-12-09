import {
  createBitcoinAddress,
  sendBitcoinToAddress,
  waitForBitcoinTransactionConfirmations,
  waitForBitcoinTransactionOutputSatoshis,
} from '@argonprotocol/apps-core/__test__/helpers/bitcoinCli.ts';
import type { IBitcoinFlowContext } from '../contexts/bitcoinContext.ts';
import type { IE2EOperationInspectState } from '../types.ts';
import type { IBitcoinUnlockReleaseState } from '../types/srcVue.ts';
import bitcoinActivateWallet from './Bitcoin.op.activateWallet.ts';
import { Operation } from './index.ts';

type IFundLockExactState = IE2EOperationInspectState<
  IBitcoinUnlockReleaseState & {
    fundedSatoshis: bigint;
    acceptedFundingSatoshis: bigint;
    hasObservedFundingSignal: boolean;
  },
  { channelState: string | null }
>;

export default new Operation<IBitcoinFlowContext, IFundLockExactState>(import.meta, {
  async inspect({ flow, state }) {
    const funding = state.lockFundingDetails;
    const [chainState, channel] = await Promise.all([
      flow.queryApp(
        (refs, args: { lockUuid?: string }) => {
          const lock = args.lockUuid
            ? refs.bitcoinLocks.getLockByUuid(args.lockUuid)
            : refs.bitcoinLocks.getActiveLocks()[0];
          if (args.lockUuid && !lock) throw new Error(`Bitcoin channel ${args.lockUuid} is unavailable.`);
          const acceptedFundingSatoshis = lock
            ? refs.bitcoinLocks.utxoTracking.getFundingUtxos(lock).reduce((sum, utxo) => sum + utxo.satoshis, 0n)
            : 0n;
          return {
            ...refs.bitcoinLocks.getLockUnlockReleaseState(lock),
            fundedSatoshis: lock?.fundedSatoshis ?? 0n,
            acceptedFundingSatoshis,
            hasObservedFundingSignal: !!lock && refs.bitcoinLocks.hasObservedFundingSignal(lock),
          };
        },
        { args: { lockUuid: funding?.lockUuid }, timeoutMs: 20_000 },
      ),
      flow.isVisible('ConnectorChannel'),
    ]);
    if (!chainState) throw new Error('Unable to read Bitcoin channel funding from the app.');
    const channelState = channel.visible
      ? await flow.getAttribute('ConnectorChannel', 'data-e2e-state', { timeoutMs: 1_000 }).catch(() => null)
      : null;
    const isComplete =
      !!funding &&
      chainState.isLockReadyForUnlock &&
      chainState.fundedSatoshis >= funding.amountSatoshis &&
      chainState.acceptedFundingSatoshis >= funding.amountSatoshis;
    const canRun = !isComplete && chainState.isPendingFunding && !!funding && !chainState.hasObservedFundingSignal;

    return {
      chainState,
      uiState: { channelState },
      state: isComplete ? 'complete' : canRun ? 'runnable' : 'processing',
      phase: channelState ? `channel:${channelState}` : undefined,
      blockers:
        canRun || isComplete
          ? []
          : [
              funding
                ? 'Waiting for the complete funding amount to be accepted on Argon.'
                : 'Funding details are unavailable.',
            ],
    };
  },

  async run({ flow, flowName, state }) {
    const funding = state.lockFundingDetails;
    if (!funding) throw new Error(`${flowName}: Bitcoin channel funding details are missing.`);

    await flow.run(bitcoinActivateWallet);
    const minerAddress = createBitcoinAddress();
    const firstSatoshis = funding.amountSatoshis / 3n;
    const fundingOutputs = [firstSatoshis, funding.amountSatoshis - firstSatoshis].map(satoshis => ({
      satoshis,
      txid: sendBitcoinToAddress(funding.address, satoshis),
    }));
    for (const { txid, satoshis } of fundingOutputs) {
      await waitForBitcoinTransactionOutputSatoshis({
        flowName,
        txid,
        address: funding.address,
        minimumSatoshis: satoshis,
        minerAddress,
      });
    }
    for (const { txid } of fundingOutputs) {
      await waitForBitcoinTransactionConfirmations({
        flowName,
        txid,
        minimumConfirmations: 8,
        minerAddress,
        mineMode: 'missing',
      });
    }

    await flow.poll<IFundLockExactState>(latest => latest.state === 'complete', {
      pollMs: 1_000,
      timeoutMs: 180_000,
      timeoutMessage: `${flowName}: the complete funding amount was not accepted on Argon.`,
    });
  },
});
