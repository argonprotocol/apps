import { OperationalFlow } from './index.ts';
import type { IE2EFlowRuntime, IE2EOperationInspectState } from '../types.ts';
import { calculatePositionReturn, type IFinancialAggregate } from '../types/srcVue.ts';

interface IAccountReviewFlowContext {
  flow: IE2EFlowRuntime;
}

function includesIds(actual: readonly number[], expected: readonly number[]): boolean {
  return expected.every(id => actual.includes(id));
}

function matchesIds(actual: readonly number[], expected: readonly number[]): boolean {
  return actual.length === expected.length && includesIds(actual, expected);
}

function matchesRenderedReturn(displayed: number, expected: number): boolean {
  const absolute = Math.abs(expected);
  let rounding = 0.5;
  if (absolute < 10) rounding = 0.005;
  else if (absolute < 100) rounding = 0.05;
  return Math.abs(displayed - expected) <= rounding + Number.EPSILON * Math.max(1, absolute);
}

type IAccountReviewFlowState = IE2EOperationInspectState<
  {
    archivedBitcoinLiquidIds: number[];
    bitcoinLiquidIds: number[];
    bondLotIds: number[];
    flexibleBondLotIds: number[];
    stakeLotIds: number[];
    historicalBondLotIds: number[];
    historicalStakeLotIds: number[];
    vaultBitcoinMapItemCount: number;
    vaultBondMapItemCount: number;
    financialSnapshot?: IFinancialAggregate;
  },
  {
    canSign: boolean;
    defaultArgonAddress?: string;
    expectedDefaultArgonAddress?: string;
    defaultEthereumAddress?: string;
    expectedEthereumAddress?: string;
    badgeVisible: boolean;
    hasTreasuryAccess: boolean;
    hasOperationsAccess: boolean;
    configuredServerLoaded: boolean;
    recoveryInProgress: boolean;
    upstreamName?: string;
    upstreamVisible: boolean;
    vaultId?: number;
    expectedBitcoinLiquidIds: number[];
    expectedArchivedBitcoinLiquidIds: number[];
    expectedBondLotIds: number[];
    expectedFlexibleBondLotIds: number[];
    expectedStakeLotIds: number[];
    expectedHistoricalBondLotIds: number[];
    expectedHistoricalStakeLotIds: number[];
    expectedReleasedBondLotIds: number[];
    expectedVaultBitcoinMapItemCount?: number;
    expectedVaultBondMapItemCount?: number;
    dataReady: boolean;
    incompleteBitcoinLiquids: Array<{ liquidId: number; issues: string[] }>;
    incompleteBondLots: Array<{ bondLotId: number; issues: string[] }>;
    invalidFinancialLabels: string[];
    invalidFinancialReturns: string[];
    expectationFailures: string[];
  }
>;

export default new OperationalFlow<IAccountReviewFlowContext, IAccountReviewFlowState>(import.meta, {
  description: 'Verify that an operational account loads its available state without signing or server access.',
  defaultTimeoutMs: 60_000,
  postRunTimeoutMs: 60_000,
  createContext: flow => ({ flow }),
  async inspect({ flow }) {
    const expectsBitcoinLiquid = flow.input.expectsBitcoinLiquid === true;
    const expectedBitcoinLiquidIds = (flow.input.expectedBitcoinLiquidIds ?? []) as number[];
    const expectedArchivedBitcoinLiquidIds = (flow.input.expectedArchivedBitcoinLiquidIds ?? []) as number[];
    const expectedBondLotIds = (flow.input.expectedBondLotIds ?? []) as number[];
    const expectedFlexibleBondLotIds = (flow.input.expectedFlexibleBondLotIds ?? []) as number[];
    const expectedStakeLotIds = (flow.input.expectedStakeLotIds ?? []) as number[];
    const expectedHistoricalBondLotIds = (flow.input.expectedHistoricalBondLotIds ?? []) as number[];
    const expectedHistoricalStakeLotIds = (flow.input.expectedHistoricalStakeLotIds ?? []) as number[];
    const expectedReleasedBondLotIds = (flow.input.expectedReleasedBondLotIds ?? []) as number[];
    const expectedVaultBitcoinMapItemCount = flow.input.expectedVaultBitcoinMapItemCount as number | undefined;
    const expectedVaultBondMapItemCount = flow.input.expectedVaultBondMapItemCount as number | undefined;
    const appState = await flow.queryApp(refs => {
      const financials = refs.getFinancials().financialPositionAggregate;
      const allBondPositions = financials.groupSummaries.bonds.positions.filter(position => {
        return position.kind === 'bond';
      });
      const incompleteBitcoinLiquids = financials.groupSummaries.bitcoin.positions.flatMap(position => {
        if (position.kind !== 'bitcoin-liquid') return [];
        const issues: string[] = [];
        if (position.cosignerGuaranteeCost === undefined) issues.push('securitization fees');
        if (position.transactionFees === undefined) issues.push('transaction fees');
        if (position.totalFees === undefined) issues.push('total fees');
        if (position.investedCost === undefined) issues.push('investment basis');
        if (position.performanceEndingCapital === undefined) issues.push('performance capital');
        if (position.totalReturn === undefined || !Number.isFinite(position.totalReturn)) issues.push('return');
        if (position.startedAt === undefined) issues.push('opening date');
        if (position.lifecycle === 'completed') {
          if (position.endedAt === undefined) issues.push('closing date');
          if (position.liquid.closeHistoryEntry?.transactionFee === undefined) issues.push('close transaction fee');
          if (position.liquid.closeHistoryEntry?.totalCloseCost === undefined) issues.push('total close cost');
        }
        if (position.liquid.history.some(entry => entry.blockTime === undefined)) issues.push('history dates');
        return issues.length ? [{ liquidId: position.liquidId, issues }] : [];
      });
      const incompleteBondLots = allBondPositions.flatMap(position => {
        const issues: string[] = [];
        if (position.investedCost === undefined) issues.push('principal basis');
        if (position.currentValue === undefined) issues.push('current value');
        if (position.startedAt === undefined) issues.push('opening date');
        if (position.returnIsComplete === false) issues.push('return history');
        const bondLotId = position.bondLot?.id ?? position.history?.bondLotId;
        return issues.length && bondLotId !== undefined ? [{ bondLotId, issues }] : [];
      });
      const invalidFinancialReturns: string[] = financials.groups.flatMap(group => {
        const percent = group.returnSummary.percent;
        return percent !== undefined && !Number.isFinite(percent) ? [group.group] : [];
      });
      const invalidFinancialLabels = financials.groups.flatMap(group =>
        group.positions.flatMap(position => (position.label.trim() ? [] : [position.id])),
      );
      if (financials.accountReturn.percent !== undefined && !Number.isFinite(financials.accountReturn.percent)) {
        invalidFinancialReturns.push('account');
      }
      for (const position of allBondPositions) {
        if ((position.paidIncome ?? 0n) < 0n) invalidFinancialReturns.push(`${position.id}: negative bond income`);
        if (position.nativeAsset !== 'ARGN') continue;
        if (
          position.currentValue !== undefined &&
          position.investedCost !== undefined &&
          position.settledPrincipalValue !== undefined &&
          position.currentValue + position.settledPrincipalValue !== position.investedCost
        ) {
          invalidFinancialReturns.push(`${position.id}: bond principal is not conserved`);
        }
      }
      if (allBondPositions.length && allBondPositions.every(position => position.returnIsComplete !== false)) {
        const bondProfit = financials.groupSummaries.bonds.returnSummary.returnAmount;
        const distributedIncome = allBondPositions.reduce((total, position) => total + (position.paidIncome ?? 0n), 0n);
        if (bondProfit !== distributedIncome) {
          invalidFinancialReturns.push('bond profit does not equal distributed income');
        }
      }
      const vaultId = refs.myVault.vaultId;
      const vaultBitcoinMapItemCount = refs.myVault.createdVault
        ? refs.bitcoinLocks
            .getAllLocks({ includeHistoryRecoveryPending: true })
            .filter(
              lock =>
                lock.vaultId === refs.myVault.createdVault!.vaultId &&
                !refs.bitcoinLocks.isInactiveForVaultDisplay(lock) &&
                (refs.bitcoinLocks.isLockFunded(lock) || refs.bitcoinLocks.isReleaseStatus(lock)),
            ).length + Object.values(refs.myVault.data.externalLocks).filter(lock => !lock.isPending).length
        : 0;
      const vaultBondMapItemCount =
        vaultId == null
          ? 0
          : (refs.getArgonBonds().data.vaultsById[vaultId]?.bondLots ?? []).filter(bondLot => bondLot.activeBonds > 0)
              .length;
      return {
        canSign: refs.canSign,
        defaultArgonAddress: refs.defaultArgonAddress,
        defaultEthereumAddress: refs.defaultEthereumAddress,
        hasTreasuryAccess: refs.config.hasExtensionTreasury,
        hasOperationsAccess: refs.config.hasExtensionOperations,
        configuredServerLoaded: refs.config.isServerAdded,
        recoveryInProgress: refs.startup.isRecoveringHistory,
        upstreamName: refs.config.upstreamOperator?.name,
        vaultId,
        vaultBitcoinMapItemCount,
        vaultBondMapItemCount,
        financialSnapshot: financials,
        incompleteBitcoinLiquids,
        incompleteBondLots,
        invalidFinancialLabels,
        invalidFinancialReturns,
      };
    });
    if (flow.input.expectsHistoricalApy && appState?.financialSnapshot) {
      const financials = appState.financialSnapshot;
      for (const name of ['bonds', 'vaulting', 'mining'] as const) {
        const summary = financials.groupSummaries[name].returnSummary;
        if (summary.investmentPositionCount === 0) continue;
        if (summary.availability !== 'available') {
          appState.invalidFinancialReturns.push(`${name} return ${summary.availability}`);
        } else if (![summary.percent, summary.apr, summary.apy].every(Number.isFinite)) {
          appState.invalidFinancialReturns.push(`${name} RTD/APR/APY unavailable`);
        }
      }
      if (financials.accountReturn.investmentPositionCount && !Number.isFinite(financials.accountReturn.apy)) {
        appState.invalidFinancialReturns.push('account APY unavailable');
      }
    }
    const financialSnapshot = appState?.financialSnapshot;
    const bitcoinLiquidPositions =
      financialSnapshot?.groupSummaries.bitcoin.positions.filter(position => position.kind === 'bitcoin-liquid') ?? [];
    const allBondPositions =
      financialSnapshot?.groupSummaries.bonds.positions.filter(position => position.kind === 'bond') ?? [];
    const bondPositions = allBondPositions.filter(position => {
      return position.bondLot !== undefined && position.lifecycle !== 'completed';
    });
    const bitcoinLiquidIds = bitcoinLiquidPositions.map(position => position.liquidId);
    const archivedBitcoinLiquidIds = bitcoinLiquidPositions
      .filter(position => position.lifecycle === 'completed')
      .map(position => position.liquidId);
    const bondLotIds = bondPositions
      .filter(position => position.bondLot?.program.type === 'Vault')
      .map(position => position.bondLot!.id);
    const flexibleBondLotIds = bondPositions
      .filter(position => position.bondLot?.program.type === 'Vault' && position.bondLot.isFlexible)
      .map(position => position.bondLot!.id);
    const stakeLotIds = bondPositions
      .filter(position => position.bondLot?.program.type === 'Argonot')
      .map(position => position.bondLot!.id);
    const historicalBondLotIds = allBondPositions.flatMap(position =>
      position.lifecycle === 'completed' &&
      position.history?.programType === 'Vault' &&
      position.history.releaseBlockNumber !== undefined
        ? [position.history.bondLotId]
        : [],
    );
    const historicalStakeLotIds = allBondPositions.flatMap(position =>
      position.lifecycle === 'completed' &&
      position.history?.programType === 'Argonot' &&
      position.history.releaseBlockNumber !== undefined
        ? [position.history.bondLotId]
        : [],
    );
    const [badgeVisible, upstreamVisible] = await Promise.all([
      flow.isVisible({ selector: '[data-read-only]' }).then(result => result.visible),
      flow.isVisible({ selector: '[data-upstream-operator]' }).then(result => result.visible),
    ]);
    const expectedDefaultArgonAddress = String(flow.input.expectedDefaultArgonAddress ?? '');
    const expectedEthereumAddress = String(flow.input.expectedEthereumAddress ?? '');
    const expectsConfiguredServer = flow.input.expectsConfiguredServer !== false;
    const expectsUpstream = flow.input.expectsUpstream !== false;
    const expectsVault = flow.input.expectsVault !== false;
    const expectsOperations = flow.input.expectsOperations !== false;
    const expectsTreasury = flow.input.expectsTreasury !== false;
    const expectsBondFinancials = flow.input.expectsBondFinancials === true;
    const hasExpectedIdentity = expectedDefaultArgonAddress
      ? appState?.defaultArgonAddress === expectedDefaultArgonAddress
      : !!expectedEthereumAddress &&
        appState?.defaultEthereumAddress?.toLowerCase() === expectedEthereumAddress.toLowerCase();
    const hasLoadedIdentity = expectedDefaultArgonAddress
      ? Boolean(appState?.defaultArgonAddress)
      : Boolean(appState?.defaultEthereumAddress);
    const hasExpectedServerState = appState?.configuredServerLoaded === expectsConfiguredServer;
    const hasExpectedUpstreamState = expectsUpstream
      ? !!appState?.upstreamName && upstreamVisible
      : !appState?.upstreamName && !upstreamVisible;
    // Stale groups preserve published values; aggregate readiness also measures freshness.
    const hasLoadedFinancialPositions =
      financialSnapshot?.netWorth !== undefined &&
      financialSnapshot.groups.every(group => {
        if (group.state !== 'ready' && group.state !== 'stale') return false;
        return group.positions.every(position => {
          if (position.currentValue === undefined) return false;
          // Unknown wallet basis affects returns, not its already-counted balance.
          return position.lifecycle !== 'unavailable' || position.kind === 'wallet-holding';
        });
      });
    const readinessBlockers: string[] = [];
    if (appState?.canSign !== false) readinessBlockers.push('app still reports signing access');
    if (!badgeVisible) readinessBlockers.push('readonly badge is not visible');
    if (appState?.recoveryInProgress) readinessBlockers.push('blockchain history recovery is still in progress');
    if (!hasLoadedIdentity) readinessBlockers.push('wallet metadata identity was not loaded');
    if (!hasLoadedFinancialPositions) {
      const blockerCount = readinessBlockers.length;
      for (const { group, state, message } of financialSnapshot?.groups.filter(
        group => group.state !== 'ready' && group.state !== 'stale',
      ) ?? []) {
        readinessBlockers.push(`${group} financials are ${state}${message ? `: ${message}` : ''}`);
      }
      if (readinessBlockers.length === blockerCount) {
        readinessBlockers.push(`financial positions are ${financialSnapshot?.readiness ?? 'loading'}`);
      }
    }
    for (const { liquidId, issues } of appState?.incompleteBitcoinLiquids ?? []) {
      readinessBlockers.push(`Bitcoin Liquid ${liquidId} is incomplete: ${issues.join(', ')}`);
    }
    for (const { bondLotId, issues } of appState?.incompleteBondLots ?? []) {
      readinessBlockers.push(`Bond lot ${bondLotId} is incomplete: ${issues.join(', ')}`);
    }
    if (appState?.invalidFinancialReturns.length) {
      readinessBlockers.push(`financial returns are invalid: ${appState.invalidFinancialReturns.join(', ')}`);
    }

    const expectationFailures: string[] = [];
    if (appState?.hasOperationsAccess !== expectsOperations) {
      expectationFailures.push(`operations access should be ${expectsOperations ? 'enabled' : 'disabled'}`);
    }
    if (appState?.hasTreasuryAccess !== expectsTreasury) {
      expectationFailures.push(`treasury access should be ${expectsTreasury ? 'enabled' : 'disabled'}`);
    }
    if (!hasExpectedIdentity) expectationFailures.push('wallet metadata identity does not match the account package');
    if (!hasExpectedServerState) expectationFailures.push('configured server state does not match the account package');
    if (!hasExpectedUpstreamState)
      expectationFailures.push('upstream operator state does not match the account package');
    if (expectsVault && appState?.vaultId == null) expectationFailures.push('on-chain vault state was not loaded');
    if (expectsBitcoinLiquid && !bitcoinLiquidIds.length) {
      expectationFailures.push('expected Bitcoin Liquid history was not loaded');
    }
    if (!includesIds(archivedBitcoinLiquidIds, expectedArchivedBitcoinLiquidIds)) {
      expectationFailures.push('expected archived Bitcoin Liquid history was not recovered');
    }
    if (!includesIds(bitcoinLiquidIds, expectedBitcoinLiquidIds)) {
      expectationFailures.push('expected Bitcoin Liquid history was not loaded');
    }
    if (!matchesIds(bondLotIds, expectedBondLotIds))
      expectationFailures.push('expected bond positions were not loaded');
    if (!matchesIds(flexibleBondLotIds, expectedFlexibleBondLotIds)) {
      expectationFailures.push('expected flexible bond positions were not loaded');
    }
    if (!matchesIds(stakeLotIds, expectedStakeLotIds))
      expectationFailures.push('expected stake positions were not loaded');
    if (!includesIds(historicalBondLotIds, expectedHistoricalBondLotIds)) {
      expectationFailures.push('expected historical bond positions were not loaded');
    }
    if (!includesIds(historicalStakeLotIds, expectedHistoricalStakeLotIds)) {
      expectationFailures.push('expected historical stake positions were not loaded');
    }
    const releasedLotIds = [...historicalBondLotIds, ...historicalStakeLotIds];
    if (!includesIds(releasedLotIds, expectedReleasedBondLotIds)) {
      expectationFailures.push('chain-released bond lots were not loaded as history');
    }
    if (expectsBondFinancials && !bondLotIds.length && !stakeLotIds.length) {
      expectationFailures.push('no bond or stake financial positions were loaded');
    }
    if (
      expectedVaultBitcoinMapItemCount !== undefined &&
      (appState?.vaultBitcoinMapItemCount ?? 0) < expectedVaultBitcoinMapItemCount
    ) {
      expectationFailures.push('vault Bitcoin treemap omitted expected positions');
    }
    if (
      expectedVaultBondMapItemCount !== undefined &&
      (appState?.vaultBondMapItemCount ?? 0) < expectedVaultBondMapItemCount
    ) {
      expectationFailures.push('vault bond treemap omitted expected positions');
    }
    if (appState?.invalidFinancialLabels.length) {
      expectationFailures.push(`financial positions have blank labels: ${appState.invalidFinancialLabels.join(', ')}`);
    }
    const isDataReady = readinessBlockers.length === 0;
    const uiValidated = flow.getData<boolean>('App.flow.accountReview.uiValidated') === true;
    const blockers = [...readinessBlockers, ...expectationFailures];
    if (!uiValidated) blockers.push('account UI validation pending');

    return {
      chainState: {
        archivedBitcoinLiquidIds,
        bitcoinLiquidIds,
        bondLotIds,
        flexibleBondLotIds,
        stakeLotIds,
        historicalBondLotIds,
        historicalStakeLotIds,
        vaultBitcoinMapItemCount: appState?.vaultBitcoinMapItemCount ?? 0,
        vaultBondMapItemCount: appState?.vaultBondMapItemCount ?? 0,
        financialSnapshot: appState?.financialSnapshot,
      },
      uiState: {
        canSign: appState?.canSign ?? true,
        defaultArgonAddress: appState?.defaultArgonAddress,
        expectedDefaultArgonAddress,
        defaultEthereumAddress: appState?.defaultEthereumAddress,
        expectedEthereumAddress,
        badgeVisible,
        hasTreasuryAccess: appState?.hasTreasuryAccess ?? false,
        hasOperationsAccess: appState?.hasOperationsAccess ?? false,
        configuredServerLoaded: appState?.configuredServerLoaded ?? false,
        recoveryInProgress: appState?.recoveryInProgress ?? false,
        upstreamName: appState?.upstreamName,
        upstreamVisible,
        vaultId: appState?.vaultId,
        expectedBitcoinLiquidIds,
        expectedArchivedBitcoinLiquidIds,
        expectedBondLotIds,
        expectedFlexibleBondLotIds,
        expectedStakeLotIds,
        expectedHistoricalBondLotIds,
        expectedHistoricalStakeLotIds,
        expectedReleasedBondLotIds,
        expectedVaultBitcoinMapItemCount,
        expectedVaultBondMapItemCount,
        dataReady: Boolean(isDataReady),
        incompleteBitcoinLiquids: appState?.incompleteBitcoinLiquids ?? [],
        incompleteBondLots: appState?.incompleteBondLots ?? [],
        invalidFinancialLabels: appState?.invalidFinancialLabels ?? [],
        invalidFinancialReturns: appState?.invalidFinancialReturns ?? [],
        expectationFailures,
      },
      state: blockers.length === 0 ? 'complete' : 'runnable',
      blockers,
    };
  },
  async run({ flow }) {
    let readinessBlockers: string[] = [];
    const ready = await flow
      .poll<IAccountReviewFlowState>(
        latest => {
          readinessBlockers = latest.blockers;
          return latest.uiState.dataReady && latest.uiState.expectationFailures.length === 0;
        },
        {
          pollMs: 1_000,
          timeoutMs: 60_000,
          timeoutMessage: 'Account did not finish loading its expected readonly state.',
        },
      )
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message} Blockers: ${readinessBlockers.join('; ')}`, { cause: error });
      });
    const financialSnapshot = ready.chainState.financialSnapshot;
    if (!financialSnapshot) throw new Error('Account review did not produce financial state');
    const allBondPositions = financialSnapshot.groupSummaries.bonds.positions.filter(
      position => position.kind === 'bond',
    );
    const bondPositions = allBondPositions.filter(position => {
      return position.bondLot !== undefined && position.lifecycle !== 'completed';
    });

    if (ready.chainState.bitcoinLiquidIds.length) {
      const bitcoinScreen = await flow.isVisible('BitcoinScreen');
      if (!bitcoinScreen.visible) {
        await flow.click('LeftBar.goto(TopTab.BitcoinLocks)', { timeoutMs: 10_000 });
        await flow.waitFor('BitcoinScreen', { timeoutMs: 10_000 });
      }
      if (ready.chainState.archivedBitcoinLiquidIds.length) {
        const archiveSummary = {
          selector:
            '[data-testid="BitcoinScreen"] details:not([open]):has([data-testid^="BitcoinLiquid.archived-"]) > summary',
        };
        if ((await flow.isVisible(archiveSummary)).visible) await flow.click(archiveSummary);
      }
    }

    const expectedHistoryReturns = flow.input.expectedBitcoinReturnPercentByLiquidId as
      | Record<number, number>
      | undefined;
    if (expectedHistoryReturns) {
      const oracleIds = Object.keys(expectedHistoryReturns)
        .map(Number)
        .sort((left, right) => left - right);
      const expectedIds = [...ready.uiState.expectedArchivedBitcoinLiquidIds].sort((left, right) => left - right);
      if (!oracleIds.length || JSON.stringify(oracleIds) !== JSON.stringify(expectedIds)) {
        throw new Error('The independent Bitcoin return oracle must cover every expected archived Liquid');
      }
    }

    // Mint payouts can update active and archived Liquids while navigating.
    // Read the rendered values and their current financial position in one app command.
    const readLiquidUi = async (liquidId: number, testIds: string[]) => {
      const result = await flow.queryApp(
        (refs, args) => {
          const { liquidId, testIds } = args;
          const bitcoinGroup = refs.getFinancials().financialPositionAggregate.groupSummaries.bitcoin;
          const financialPosition = bitcoinGroup.positions
            .filter(position => position.kind === 'bitcoin-liquid')
            .find(position => position.liquidId === liquidId);
          if (!financialPosition) {
            throw new Error(`Bitcoin Liquid ${liquidId} has no financial position liquidity`);
          }

          const texts = testIds.map(testId => {
            const element = document.querySelector(`[data-testid="${testId}"]`);
            if (!element) throw new Error(`Bitcoin Liquid ${liquidId} did not render ${testId}`);
            return element.textContent?.trim() ?? '';
          });
          return {
            financialPosition,
            bitcoinGroup,
            texts,
          };
        },
        { args: { liquidId, testIds } },
      );
      if (!result) throw new Error(`Unable to inspect Bitcoin Liquid ${liquidId} and its rendered values`);
      return result;
    };
    const parseRenderedCents = (text: string): bigint => {
      if (!/\d/.test(text)) throw new Error(`Rendered amount is unavailable: ${text}`);
      const amount = text.replace(/[^\d.-]/g, '');
      const [whole = '0', fraction = ''] = amount.split('.');
      return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
    };

    for (const liquidId of ready.chainState.bitcoinLiquidIds) {
      const isArchived = ready.chainState.archivedBitcoinLiquidIds.includes(liquidId);
      if (!isArchived) {
        const {
          financialPosition,
          texts: [dashboardLiquidityText],
        } = await readLiquidUi(liquidId, [`BitcoinLiquid.grantedLiquidity-${liquidId}`]);
        const grantedLiquidity = financialPosition.receivedLiquidity + financialPosition.pendingLiquidity;
        const expectedGrantedCents = (grantedLiquidity + 5_000n) / 10_000n;
        if (parseRenderedCents(dashboardLiquidityText) !== expectedGrantedCents) {
          throw new Error(
            `Bitcoin Liquid ${liquidId} rendered ${dashboardLiquidityText} liquidity on the dashboard instead of its granted amount`,
          );
        }
      }
      await flow.click({ testId: `BitcoinLiquid.${isArchived ? 'archived' : 'active'}-${liquidId}` });
      try {
        await flow.waitFor('BitcoinLiquidDetailOverlay', { timeoutMs: 10_000 });
      } catch (error) {
        const [details, openDialogs] = await Promise.all([
          flow.isVisible('BitcoinLiquidDetailOverlay'),
          flow.count({ selector: '[role="dialog"][data-state="open"]' }),
        ]);
        throw new Error(
          `Bitcoin Liquid ${liquidId} detail did not open (exists=${details.exists}, visible=${details.visible}, openDialogs=${openDialogs}): ${String(error)}`,
        );
      }
      const {
        financialPosition,
        bitcoinGroup,
        texts: [receivedLiquidityText, returnText, disbursementsText, detailsText],
      } = await readLiquidUi(liquidId, [
        'BitcoinLiquid.details.receivedLiquidity',
        'BitcoinLiquid.details.return',
        'BitcoinLiquid.details.disbursements',
        'BitcoinLiquidDetailOverlay',
      ]);
      const expectedReceivedCents = (financialPosition.receivedLiquidity + 5_000n) / 10_000n;
      if (parseRenderedCents(receivedLiquidityText) !== expectedReceivedCents) {
        throw new Error(
          `Bitcoin Liquid ${liquidId} rendered ${receivedLiquidityText} received instead of its financial position value`,
        );
      }
      if (!/^-?[\d,.]+%$/.test(returnText)) {
        throw new Error(`Bitcoin Liquid ${liquidId} rendered an invalid return: ${returnText}`);
      }
      const expectedReturn = calculatePositionReturn([financialPosition], bitcoinGroup).percent;
      const displayedReturn = Number(returnText.replaceAll(',', '').replaceAll('%', ''));
      if (expectedReturn === undefined || !matchesRenderedReturn(displayedReturn, expectedReturn)) {
        throw new Error(
          `Bitcoin Liquid ${liquidId} return ${returnText} does not match its financial position return (${expectedReturn}%)`,
        );
      }
      const expectedFromHistory = expectedHistoryReturns?.[liquidId];
      if (expectedHistoryReturns && isArchived && expectedFromHistory === undefined) {
        throw new Error(`Archived Bitcoin Liquid ${liquidId} has no independent return expectation`);
      }
      if (expectedFromHistory !== undefined && !matchesRenderedReturn(displayedReturn, expectedFromHistory)) {
        throw new Error(
          `Bitcoin Liquid ${liquidId} return ${returnText} does not match the independent history expectation (${expectedFromHistory}%)`,
        );
      }
      if (financialPosition.paidIncome === undefined) {
        throw new Error(`Bitcoin Liquid ${liquidId} has unavailable collected earnings`);
      }
      const expectedDisbursementsCents = (financialPosition.paidIncome + 5_000n) / 10_000n;
      if (parseRenderedCents(disbursementsText) !== expectedDisbursementsCents) {
        throw new Error(`Bitcoin Liquid ${liquidId} rendered disbursements that do not match its collected earnings`);
      }
      if (isArchived && detailsText.toLowerCase().includes('unavailable')) {
        throw new Error(`Archived Bitcoin Liquid ${liquidId} rendered incomplete close history`);
      }
      await flow.click('BgOverlay.close()', { waitForDisappearMs: 10_000 });
    }

    if (ready.uiState.hasTreasuryAccess) {
      for (const section of [
        {
          ids: ready.chainState.bondLotIds,
          flexibleIds: ready.chainState.flexibleBondLotIds,
          rowKind: 'bond',
          screen: 'ArgonBondsScreen',
          tab: 'LeftBar.goto(TopTab.ArgonBonds)',
        },
        {
          ids: ready.chainState.stakeLotIds,
          flexibleIds: [] as number[],
          rowKind: 'stake',
          screen: 'ArgonotStakesScreen',
          tab: 'LeftBar.goto(TopTab.ArgonotStaking)',
        },
      ] as const) {
        await flow.click(section.tab, { timeoutMs: 10_000 });
        await flow.waitFor(section.screen, { timeoutMs: 10_000 });
        for (const bondLotId of section.ids) {
          try {
            await flow.click({ testId: `Bond.${section.rowKind}-${bondLotId}` }, { timeoutMs: 10_000 });
          } catch (error) {
            const [screenText, renderedRows, bondsState] = await Promise.all([
              flow.getText(section.screen, { timeoutMs: 2_000 }).catch(() => ''),
              flow.count({ selector: `[data-testid^="Bond.${section.rowKind}-"]` }),
              flow.queryApp(refs => ({
                isLoaded: refs.getArgonBonds().data.isLoaded,
                lots: refs.getArgonBonds().data.bondLots.map(lot => `${lot.programType}:${lot.id}`),
                renderedTestIds: [...document.querySelectorAll('.BondRecord')].map(row =>
                  row.getAttribute('data-testid'),
                ),
                screenText: document
                  .querySelector('[data-testid="ArgonBondsScreen"], [data-testid="ArgonotStakesScreen"]')
                  ?.textContent?.slice(0, 200),
              })),
            ]);
            let screenState = 'populated';
            if (screenText.includes('Unable to load')) screenState = 'error';
            else if (screenText.includes('Loading…')) screenState = 'loading';
            else if (screenText.includes('No ') && screenText.includes('Bonds')) screenState = 'empty';
            throw new Error(
              `${section.rowKind} lot ${bondLotId} has no clickable row (screen=${screenState}, renderedRows=${renderedRows}, bondsLoaded=${bondsState?.isLoaded}, loadedLots=${bondsState?.lots.join(',') ?? ''}, renderedTestIds=${bondsState?.renderedTestIds.join(',') ?? ''}, screenText=${bondsState?.screenText ?? ''}): ${String(error)}`,
            );
          }
          await flow.waitFor('BondDetailOverlay', { timeoutMs: 10_000 });
          const costBasisText = await flow.getText('Bond.details.costBasis');
          if (costBasisText.trim() === '—') {
            throw new Error(`${section.rowKind} lot ${bondLotId} rendered an unavailable principal basis`);
          }
          const isFlexible = section.flexibleIds.includes(bondLotId);
          if (isFlexible) {
            const displacementText = await flow.getText('Bond.details.flexibleDisplacement');
            const displacementPercent = Number.parseFloat(displacementText);
            if (
              !/^[\d,.]+% displaced$/.test(displacementText.trim()) ||
              displacementPercent < 0 ||
              displacementPercent > 100
            ) {
              throw new Error(
                `Flexible bond lot ${bondLotId} rendered invalid displacement: ${displacementText.trim()}`,
              );
            }
            if (!(await flow.isVisible('Bond.details.flexible')).visible) {
              throw new Error(`Flexible bond lot ${bondLotId} did not render its bond type`);
            }
          } else {
            const returnText = await flow.getText('Bond.details.return');
            if (!/^-?[\d,.]+%$/.test(returnText.trim())) {
              throw new Error(`${section.rowKind} lot ${bondLotId} rendered an invalid return: ${returnText.trim()}`);
            }
            const programType = section.rowKind === 'bond' ? 'Vault' : 'Argonot';
            const financialPosition = bondPositions.find(
              position => position.bondLot?.id === bondLotId && position.bondLot.program.type === programType,
            );
            const expectedReturn = financialPosition ? calculatePositionReturn([financialPosition]).percent : undefined;
            const displayedReturn = Number(returnText.replaceAll(',', '').replaceAll('%', ''));
            if (expectedReturn === undefined || !matchesRenderedReturn(displayedReturn, expectedReturn)) {
              throw new Error(
                `${section.rowKind} lot ${bondLotId} return ${returnText.trim()} does not match distributed income and cost basis (${expectedReturn}%)`,
              );
            }
          }
          if ((await flow.getText('BondDetailOverlay')).includes('NaN')) {
            throw new Error(`${section.rowKind} lot ${bondLotId} rendered NaN`);
          }
          await flow.click('BgOverlay.close()', { waitForDisappearMs: 10_000 });
        }
      }
    }

    if (ready.uiState.hasOperationsAccess && ready.uiState.vaultId !== undefined) {
      await flow.click('LeftBar.goto(TopTab.Vaulting)', { timeoutMs: 10_000 });
      await flow.waitFor('VaultingDashboard', { timeoutMs: 10_000 });

      for (const map of [
        {
          name: 'Bitcoin',
          button: 'View Bitcoin Liquids',
          selector:
            '[data-testid="VaultingAssetsOverlay"] [aria-labelledby="vault-assets-bitcoin"] [data-treemap-kind="item"]',
          expectedCount: ready.uiState.expectedVaultBitcoinMapItemCount,
        },
        {
          name: 'bond',
          button: 'View Argon Bonds',
          selector:
            '[data-testid="VaultingAssetsOverlay"] [aria-labelledby="vault-assets-bonds"] [data-treemap-kind="item"]',
          expectedCount: ready.uiState.expectedVaultBondMapItemCount,
        },
      ]) {
        if (map.expectedCount === undefined) continue;
        await flow.click({ selector: `[aria-label="${map.button}"]` });
        await flow.waitFor('VaultingAssetsOverlay', { timeoutMs: 10_000 });
        if (map.expectedCount > 0) await flow.waitFor({ selector: map.selector }, { timeoutMs: 10_000 });
        const visibleCount = await flow.count({ selector: map.selector });
        if (visibleCount < map.expectedCount) {
          throw new Error(
            `Vault ${map.name} treemap rendered ${visibleCount} position(s); expected at least ${map.expectedCount}`,
          );
        }
        for (let index = 0; index < visibleCount; index += 1) {
          const style = await flow.getAttribute({ selector: map.selector, index }, 'style');
          const width = Number(style?.match(/width:\s*([\d.]+)px/)?.[1] ?? 0);
          const height = Number(style?.match(/height:\s*([\d.]+)px/)?.[1] ?? 0);
          if (width <= 0 || height <= 0) {
            throw new Error(`Vault ${map.name} treemap position ${index + 1} has no visible area`);
          }
        }
        await flow.click({ selector: '[data-testid="VaultingAssetsOverlay"] h2 button' });
        await flow.waitFor('VaultingAssetsOverlay', { state: 'missing', timeoutMs: 10_000 });
      }
    }
    flow.setData('App.flow.accountReview.snapshot', financialSnapshot);
    flow.setData('App.flow.accountReview.uiValidated', true);
  },
});
