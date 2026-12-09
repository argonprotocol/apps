<!-- prettier-ignore -->
<template>
  <TooltipProvider :disableHoverableContent="true" class="flex flex-col h-full">
    <ServerConnectionStatus v-if="!bot.isReady && config.isServerInstalling" featureName="Mining" isBlocking>
      <template #icon><MiningIcon class="h-full w-full" /></template>
    </ServerConnectionStatus>

    <div data-testid="MiningDashboard" :class="myMiningSeats.isLoaded ? '' : 'opacity-30 pointer-events-none'" class="flex min-w-0 flex-col h-full gap-y-2 grow">
      <span data-testid="TotalBlocksMined" :data-value="totalBlocksMined" class="sr-only">{{ totalBlocksMined }}</span>

      <section box DashboardOperations class="flex flex-col px-2 text-center">
        <header class="flex flex-row justify-between px-2 text-slate-900/80 select-none">
          <span class="flex flex-row items-center text-lg leading-6 font-bold text-slate-700/50">
            Mining Operations
          </span>
          <div class="flex flex-row items-center gap-x-4 text-argon-600 text-base font-light ">
            <button type="button" @click="basicEmitter.emit('openBotEditOverlay')" class="cursor-pointer hover:opacity-80">
              Edit Settings
            </button>
            <div class="w-px h-8/12 bg-slate-600/30" />
            <button type="button" @click="basicEmitter.emit('openMiningCapitalOverlay')" class="cursor-pointer hover:opacity-80">
              Adjust Capital
            </button>
            <div class="w-px h-8/12 bg-slate-600/30" />
            <button type="button" @click="basicEmitter.emit('openMiningGoalsOverlay')" class="cursor-pointer hover:opacity-80">
              Set Goals
            </button>
          </div>
        </header>
      </section>

      <section class="flex flex-row gap-x-2 h-[12%]">
        <TooltipRoot>
          <TooltipTrigger as="button" type="button" aria-label="View completed mining seats" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="basicEmitter.emit('openMiningSeatsOverlay', 'completed')">
            <span :class="isHistoricalMetricsPending ? 'opacity-75' : ''">{{ visibleMiningMetrics ? numeral(visibleMiningMetrics.completedSeatCount).format('0,0') : '--' }}</span>
            <label>Completed Seats</label>
          </TooltipTrigger>
          <TooltipContent side="bottom" :sideOffset="-10" align="start" :collisionPadding="9" class="bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 p-4 w-xs text-slate-900/60">
            The number of mining seats that have completed their full mining term.
            <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
          </TooltipContent>
        </TooltipRoot>
        <TooltipRoot>
          <TooltipTrigger as="button" type="button" aria-label="View working mining seats" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="basicEmitter.emit('openMiningSeatsOverlay')">
            <span>{{ myMiningSeats.isLoaded ? numeral(myMiningSeats.activeSeats.seatCount).format('0,0') : '--' }}</span>
            <label>Working Seats</label>
          </TooltipTrigger>
          <TooltipContent side="bottom" :sideOffset="-10" align="center" :collisionPadding="9" class="text-center bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 p-4 w-xs text-slate-900/60">
            The number of mining seats currently working across your cohorts.
            <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
          </TooltipContent>
        </TooltipRoot>
        <TooltipRoot>
          <TooltipTrigger as="button" type="button" aria-label="View mining capital invested" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="showCapitalInvestedOverlay = true">
            <span v-if="miningCapital.depositedValue !== undefined" :class="miningCapital.isRefreshing || miningCapital.loadError ? 'opacity-75' : ''">
              {{ currency.symbol }}{{ microgonToMoneyNm(miningCapital.depositedValue).formatIfElse('< 100', '0.00', '0,0') }}
            </span>
            <span v-else>--</span>
            <label>Capital Invested</label>
          </TooltipTrigger>
          <TooltipContent side="bottom" :sideOffset="-10" align="center" :collisionPadding="9" class="text-center bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 p-4 w-xs text-slate-900/60">
            Recorded ARGN and ARGNOT deposits into your mining wallet. ARGNOT is valued at its deposit price.
            <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
          </TooltipContent>
        </TooltipRoot>
        <TooltipRoot>
          <TooltipTrigger as="button" type="button" aria-label="View mining revenue history" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="showRevenueOverlay = true">
            <span v-if="visibleMiningMetrics" :class="isHistoricalMetricsPending ? 'opacity-75' : ''">
              {{ currency.symbol
              }}{{ microgonToMoneyNm(visibleMiningMetrics.financialGroup.returnSummary.returnAmount ?? 0n).formatIfElse('< 100', '0.00', '0,0') }}
            </span>
            <span v-else :class="isHistoricalMetricsPending ? 'opacity-75' : ''">--</span>
            <label>Capital Collected</label>
          </TooltipTrigger>
          <TooltipContent side="bottom" :sideOffset="-10" align="end" :collisionPadding="9" class="text-right bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 p-4 w-xs text-slate-900/60">
            Value and income earned to date, less invested cost, for the mining terms included in your returns.
            <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
          </TooltipContent>
        </TooltipRoot>
        <TooltipRoot>
          <TooltipTrigger as="button" type="button" aria-label="View mining returns history" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="showReturnsOverlay = true">
            <span v-if="visibleMiningMetrics?.financialGroup.returnSummary.percent !== undefined" :class="isHistoricalMetricsPending ? 'opacity-75' : ''">
              <Returns :returns="visibleMiningMetrics.financialGroup.returnSummary" :showLabel="false" />
            </span>
            <span v-else :class="isHistoricalMetricsPending ? 'opacity-75' : ''">--</span>
            <label>Mining {{ config.returnMetric }}</label>
          </TooltipTrigger>
          <TooltipContent side="bottom" :sideOffset="-10" align="end" :collisionPadding="9" class="text-right bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 p-4 w-xs text-slate-900/60">
            <template v-if="config.returnMetric === 'APR'">Your annualized return without compounding</template>
            <template v-else-if="config.returnMetric === 'APY'">Your annualized return assuming reinvestment at the same rate</template>
            <template v-else>Your return to date</template>
            across mining terms and mining ARGNOT positions.
            <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
          </TooltipContent>
        </TooltipRoot>
<!--        <div v-if="isHistoricalMetricsPending" class="flex items-center gap-1.5 px-2.5 text-xs text-slate-500">-->
<!--          <span v-if="bot.state?.historyError">Mining earnings history could not be loaded.</span>-->
<!--          <span v-else-if="bot.historicalDbError">Past mining earnings are temporarily out of date.</span>-->
<!--          <span v-else>Loading past mining earnings: {{ numeral(historicalMetricsProgress).format('0.0') }}%</span>-->
<!--          <TooltipRoot>-->
<!--            <TooltipTrigger as="span" tabindex="0" aria-label="About mining earnings history" class="inline-flex cursor-help text-slate-400 hover:text-slate-600">-->
<!--              <InformationCircleIcon class="size-4" />-->
<!--            </TooltipTrigger>-->
<!--            <TooltipPortal>-->
<!--              <TooltipContent side="top" align="center" :sideOffset="8" :collisionPadding="9" :style="floatingZIndex" class="max-w-xs rounded-md border border-gray-800/20 bg-white p-3 text-sm text-slate-700 shadow-2xl">-->
<!--                <template v-if="bot.state?.historyError">Something failed during the restoration of your mining earnings history. If you'd like help, you can use the Troubleshoot link to download a debugging package and send it to a Core Developer on Discord.</template>-->
<!--                <template v-else-if="bot.historicalDbError">The desktop will retry loading older mining records when the bot updates.</template>-->
<!--                <template v-else>These totals will update when older earnings finish loading.</template>-->
<!--                <TooltipArrow :width="16" :height="8" class="-mt-px fill-white stroke-[0.5px] stroke-gray-800/20" />-->
<!--              </TooltipContent>-->
<!--            </TooltipPortal>-->
<!--          </TooltipRoot>-->
<!--          <button v-if="bot.state?.historyError" type="button" class="ml-1 cursor-pointer text-argon-600 underline" @click="basicEmitter.emit('openTroubleshootingOverlay', { screen: 'overview' })">Troubleshoot</button>-->
<!--        </div>-->
      </section>

      <section box data-testid="MiningDashboard.biddingBot" class="flex shrink-0 flex-col px-2 text-center">
        <header class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-slate-400/30 px-2 pt-0.5 pb-1 text-slate-900/80 select-none">
          <span class="flex flex-row items-center text-lg font-bold text-slate-700/50" :title="'Frame #' + currentFrame.id">
            Automated Bidding Bot
          </span>
          <div class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-gray-400">
            <template v-if="currentFrameDetail?.auctionCloseTick">Auction is closing</template>
            <CountdownClock v-else-if="countdownAuctionCloseAt" :time="countdownAuctionCloseAt" v-slot="{ days, hours, minutes, seconds, isFinished }">
              <span v-if="isFinished">Auction is closing</span>
              <span v-else>
                Auction will begin closing in
                <template v-if="days">{{ days }}d, </template>
                <template v-if="hours">{{ hours }}h, </template>
                {{ minutes }}m, {{ seconds }}s
              </span>
            </CountdownClock>
          </div>
        </header>

        <div class="flex py-2 text-gray-500">
          <div class="mx-0 min-w-0 flex-1">
            <Tooltip asChild side="top" :open="isCapitalTooltipOpen && capitalFeedback !== 'idle'" @update:open="isCapitalTooltipOpen = $event">
              <button
                type="button"
                aria-label="Available Capital"
                @click="basicEmitter.emit('openMiningCapitalOverlay')"
                :class="{
                  'bg-amber-50 hover:bg-amber-100': isCapitalFeedbackWarning,
                  'hover:bg-argon-20': !isCapitalFeedbackWarning,
                }"
                class="flex w-full cursor-pointer flex-col items-center justify-center gap-y-1 rounded pt-2 pb-1"
              >
                <span
                  data-testid="MiningDashboard.capitalStatus"
                  aria-live="polite"
                  :class="{
                    'text-amber-700': isCapitalFeedbackWarning,
                  }"
                  class="flex items-center justify-center gap-x-1 whitespace-nowrap text-base font-normal"
                >
                  <ArrowPathIcon v-if="capitalFeedback === 'updating'" aria-hidden="true" class="size-4 shrink-0 motion-safe:animate-spin" />
                  <ExclamationTriangleIcon v-else-if="isCapitalFeedbackWarning" aria-hidden="true" class="size-4 shrink-0" />
                  <template v-if="capitalFeedback === 'updating'">Updating Capital</template>
                  <template v-else-if="capitalFeedback === 'failed'">Capital Change Failed</template>
                  <span v-else-if="capitalFeedback === 'insufficient-argon-balance'" data-testid="MiningDashboard.capitalAlert">More ARGN Needed</span>
                  <span v-else-if="capitalFeedback === 'insufficient-argonot-balance'" data-testid="MiningDashboard.capitalAlert">More ARGNOT Needed</span>
                  <template v-else>Available Capital</template>
                </span>
                <span data-testid="MiningDashboard.botCapital" class="text-argon-600 flex flex-wrap items-center justify-center gap-x-2 font-mono text-lg font-bold">
                  <span>
                    {{
                      microgonToArgonNm(availableMiningCapital.microgons).format(
                        showAvailableCapitalDecimals ? '0,0.00' : '0,0',
                        Math.floor,
                      )
                    }}
                    ARGN
                  </span>
                  <span>·</span>
                  <span>
                    {{
                      micronotToArgonotNm(availableMiningCapital.micronots).format(
                        showAvailableCapitalDecimals ? '0,0.00' : '0,0',
                        Math.floor,
                      )
                    }}
                    ARGNOT
                  </span>
                </span>
              </button>
              <template #content>
                <template v-if="capitalFeedback === 'updating'">Your mining capital change is being processed. Transfers must finish before the change is complete.</template>
                <template v-else-if="capitalFeedback === 'failed'">{{ capitalChangeError }} Open Available Capital to retry.</template>
                <template v-else-if="isCapitalFeedbackWarning">
                  <template v-if="miningGoalShortfall">
                    You need {{ numeral(miningGoalShortfall).format('0,0') }} more mining {{ miningGoalShortfall === 1 ? 'seat' : 'seats' }} to reach your <template v-if="config.miningGoals.type === 'MinPercent'">{{ config.miningGoals.percent }}% </template><template v-if="config.miningGoals.period === 'Day'">daily </template>goal.
                  </template>
                  <template v-if="hasUnderfundedBid && capitalFeedback === 'insufficient-argon-balance'">
                    You need <template v-if="capitalShortfall && capitalShortfall.microgons > 0n">{{ microgonToArgonNm(capitalShortfall.microgons).format('0,0.[00]') }}</template> more ARGN to cover your current maximum bid.
                  </template>
                  <template v-else-if="capitalFeedback === 'insufficient-argon-balance'">
                    You need <template v-if="capitalShortfall && capitalShortfall.microgons > 0n">{{ microgonToArgonNm(capitalShortfall.microgons).format('0,0.[00]') }}</template> more ARGN to fully fund mining bids and transaction fees.
                  </template>
                  <template v-else>
                    You need <template v-if="capitalShortfall && capitalShortfall.micronots > 0n">{{ micronotToArgonotNm(capitalShortfall.micronots).format('0,0.[00]') }}</template> more ARGNOT to stake for more mining seats.
                  </template>
                </template>
              </template>
            </Tooltip>
          </div>
          <div class="seats-available mx-2 min-w-0 flex-none border-x border-slate-300 px-2">
            <button type="button" aria-label="View winning mining bids" @click="basicEmitter.emit('openMiningWinningBidsOverlay')" class="flex h-full w-full cursor-pointer flex-col items-center gap-y-1 px-3 pt-2 pb-1 hover:bg-argon-20">
              <span class="text-base font-normal whitespace-nowrap text-gray-500">Winning Bids</span>
              <span class="text-argon-600 font-mono text-lg font-bold">
                <span data-testid="MiningDashboard.winningBids">
                  <template v-if="myWinningBidCount !== undefined">{{ numeral(myWinningBidCount).format('0,0') }}</template>
                  <template v-else>--</template>
                </span>/<span data-testid="MiningDashboard.auctionSeats">
                  <template v-if="auctionSeatCount !== undefined">{{ numeral(auctionSeatCount).format('0,0') }}</template>
                  <template v-else>--</template>
                </span>
              </span>
            </button>
          </div>
          <div class="min-w-0 flex-1">
            <button v-if="expectedReturn || currentPrice === null" type="button" aria-label="View expected return per mining seat" @click="seatValueView = 'return'" class="flex w-full cursor-pointer flex-col items-center gap-y-1 px-3 pt-2 pb-1 hover:bg-argon-20" title="Estimated at the current price and configured growth assumptions, including transaction fees. The winning price may rise before auction close. Actual returns may differ.">
              <span class="text-base font-normal text-gray-500">Estimated Return</span>
              <span data-testid="MiningDashboard.expectedReturn" class="text-argon-600 flex flex-wrap items-center justify-center gap-x-2 font-mono text-lg font-bold">
                <template v-if="expectedReturn">
                  <span><Returns :returns="expectedReturn" metric="RTD" :showLabel="false" /> in 10 days</span>
                  <span>·</span>
                  <Returns :returns="expectedReturn" metric="APY" />
                </template>
                <span v-else>--</span>
              </span>
            </button>
            <div v-else class="flex flex-col items-center gap-y-1 px-3 pt-2 pb-1">
              <button type="button" @click="seatValueView = 'return'" class="cursor-pointer text-base font-normal text-gray-500">Estimated Return</button>
              <div class="flex items-baseline justify-center gap-x-2 whitespace-nowrap">
                <button type="button" aria-label="View expected return per mining seat" @click="seatValueView = 'return'" data-testid="MiningDashboard.expectedReturn" class="text-argon-600 cursor-pointer font-mono text-lg font-bold">Unavailable</button>
                <span class="text-sm">(<button type="button" class="cursor-pointer underline underline-offset-2 hover:opacity-80" @click="getBiddingCalculator()">Retry</button>)</span>
              </div>
            </div>
          </div>
        </div>

        <div class="grid grid-cols-10 border-t border-slate-400/30 pt-2 text-gray-500">
          <button type="button" aria-label="View mining price history" @click="showPriceHistoryOverlay = true" class="col-span-3 flex min-w-0 cursor-pointer flex-col items-center justify-center gap-y-1 px-3 py-2 hover:bg-argon-20">
            <span class="text-base font-normal text-gray-500">Current Market Price</span>
            <span data-testid="MiningDashboard.lowestBid" class="text-argon-600 font-mono text-lg font-bold">
              <template v-if="currentPrice !== null">{{ currency.symbol }}{{ microgonToMoneyNm(currentPrice).format('0,0.00') }}</template>
              <template v-else>--</template>
            </span>
          </button>
          <div class="col-span-4 mx-2 min-w-0 border-x border-slate-300 px-2">
            <Tooltip asChild side="top" :open="isBidTooltipOpen && (bidFeedback !== 'idle' || !!serverBidActivity || !!botBidRange)" @update:open="isBidTooltipOpen = $event">
              <button
                type="button"
                aria-label="Set today's high bid"
                @click="openHighBidOverlay"
                :class="{
                  'bg-amber-50 hover:bg-amber-100': isBidFeedbackWarning,
                  'bg-red-50 hover:bg-red-100': isBidFeedbackError,
                  'hover:bg-argon-20': !isBidFeedbackWarning && !isBidFeedbackError,
                }"
                class="flex h-full w-full cursor-pointer flex-col items-center justify-center gap-y-1 rounded px-3 py-2"
              >
                <span
                  data-testid="MiningDashboard.bidStatus"
                  aria-live="polite"
                  :class="{
                    'text-amber-700': isBidFeedbackWarning,
                    'text-red-700': isBidFeedbackError,
                  }"
                  class="flex items-center justify-center gap-x-1 whitespace-nowrap text-base font-normal"
                >
                  <ArrowPathIcon v-if="isBidFeedbackBusy" aria-hidden="true" class="size-4 shrink-0 motion-safe:animate-spin" />
                  <span v-else-if="isBidFeedbackError || isBidFeedbackWarning" :data-testid="isBidFeedbackWarning ? 'MiningDashboard.bidPriceAlert' : undefined" class="flex size-4 shrink-0">
                    <ExclamationTriangleIcon class="size-4" aria-hidden="true" />
                  </span>
                  <template v-if="bidFeedback === 'saving'">Updating Bot Settings</template>
                  <template v-else-if="bidFeedback === 'save-failed'">Bid Save Failed</template>
                  <template v-else-if="bidFeedback === 'increasing-low-bid'">Increasing Low Bid<template v-if="pendingLowBidAmount !== undefined"> By {{ currency.symbol }}{{ microgonToMoneyNm(pendingLowBidAmount).format('0,0.00') }}</template></template>
                  <template v-else-if="bidFeedback === 'higher-bid'">Increasing High Bid<template v-if="pendingHighBidChange !== undefined"> By {{ currency.symbol }}{{ microgonToMoneyNm(pendingHighBidChange).format('0,0.00') }}</template></template>
                  <template v-else-if="bidFeedback === 'lower-bid'">Decreasing High Bid<template v-if="pendingHighBidChange !== undefined"> By {{ currency.symbol }}{{ microgonToMoneyNm(pendingHighBidChange).format('0,0.00') }}</template></template>
                  <template v-else-if="bidFeedback === 'updating'">Submitting Bids</template>
                  <template v-else-if="bidFeedback === 'out-of-range'">Out of Range Bid</template>
                  <template v-else-if="bidFeedback === 'max-bid-too-low'">Maximum Bid Too Low</template>
                  <template v-else>Your Current Bid Range</template>
                </span>
                <span data-testid="MiningDashboard.submittedBid" class="text-argon-600 font-mono text-lg font-bold">
                  <template v-if="bidFeedback === 'closed'">Auction Closed</template>
                  <template v-else-if="bidFeedback === 'loading'">Loading Data</template>
                  <template v-else-if="bidFeedback === 'reconnecting'">Reconnecting</template>
                  <template v-else-if="displayedBidRange">{{ currency.symbol }}{{ microgonToMoneyNm(displayedBidRange.minimum).format('0,0.00') }} TO {{ currency.symbol }}{{ microgonToMoneyNm(displayedBidRange.maximum).format('0,0.00') }}</template>
                  <template v-else-if="myWinningBidCount === 0">NO BIDS</template>
                  <template v-else>--</template>
                </span>
              </button>
              <template #content>
                <span v-if="serverBidActivity" data-testid="MiningDashboard.bidChainStatus" :class="{ 'text-red-700': bidTransaction?.status === 'failed' || bidTransaction?.verificationError }" class="mb-2 block">
                  <template v-if="serverBidActivity.status === 'invalidated'">{{ serverBidActivity.reason }}</template>
                  <template v-else-if="bidTransaction?.verificationError">{{ bidTransaction.verificationError }}</template>
                  <template v-else-if="bidTransaction?.status === 'failed'">{{ bidTransaction.error }}<template v-if="serverBidActivity.status === 'pending'"> Waiting for retry.</template></template>
                  <template v-else-if="bidTransaction?.status === 'pending' && bidTransaction.submissionStatus === 'preparing'">Preparing submission at block #{{ numeral(bidTransaction.preparedAtBlock).format('0,0') }}</template>
                  <template v-else-if="bidTransaction?.status === 'pending' && bidTransaction.submissionStatus === 'unknown'">Submission not acknowledged · checking chain status<template v-if="bidTransaction.submissionError">. {{ bidTransaction.submissionError }}</template></template>
                  <template v-else-if="bidTransaction?.status === 'pending'">
                    <template v-if="bidTransaction.error">{{ bidTransaction.error }} Checking chain status.</template>
                    <template v-else>Submitted<template v-if="bidTransaction.submittedAtBlock !== undefined"> at block #{{ numeral(bidTransaction.submittedAtBlock).format('0,0') }}</template> · waiting for inclusion</template>
                  </template>
                  <template v-else-if="bidTransaction?.inclusion">
                    <template v-if="bidTransaction.status === 'finalized'">Finalized in block #{{ numeral(bidTransaction.inclusion.blockNumber).format('0,0') }}<template v-if="serverBidActivity.status === 'pending'"> · verifying bid change</template></template>
                    <template v-else>Included in block #{{ numeral(bidTransaction.inclusion.blockNumber).format('0,0') }} · {{ bidTransaction.confirmations }} {{ bidTransaction.confirmations === 1 ? 'confirmation' : 'confirmations' }}<template v-if="bidTransaction.error"> · {{ bidTransaction.error }}</template></template>
                  </template>
                  <template v-else-if="serverBidActivity.status === 'pending'">Waiting for the bot to submit</template>
                  <template v-else-if="serverBidActivity.completedAtBlock !== undefined">Applied at block #{{ numeral(serverBidActivity.completedAtBlock).format('0,0') }}</template>
                </span>
                <template v-if="serverBidActivity?.error">{{ serverBidActivity.error }}</template>
                <template v-else-if="bidFeedback === 'out-of-range'">
                  Your high bid is below the current market price. Increase your high bid to compete for a mining seat.
                </template>
                <template v-else-if="bidSubmissionFundingBlocker === 'insufficient-argon-balance'">The bot needs more ARGN before it can submit a bid.</template>
                <template v-else-if="bidSubmissionFundingBlocker === 'insufficient-argonot-balance'">The bot needs more ARGNOT before it can submit a bid.</template>
                <template v-else-if="bidFeedback === 'saving'">Applying your bid settings. Your current winning range remains visible.</template>
                <template v-else-if="bidFeedback === 'increasing-low-bid'">Applying your custom low bid. Your current bid range remains visible.</template>
                <template v-else-if="bidFeedback === 'higher-bid' || bidFeedback === 'lower-bid' || bidFeedback === 'updating'">
                  The bot is submitting or finalizing bids.
                  <template v-if="bot.miningActivities && serverBidActivity?.target !== undefined">Requested maximum: {{ currency.symbol }}{{ microgonToMoneyNm(serverBidActivity.target).format('0,0.00') }}.</template>
                  <template v-else-if="!bot.miningActivities && liveBotState?.pendingBidIncreaseMaxMicrogonsPerSeat != null">Submitting maximum: {{ currency.symbol }}{{ microgonToMoneyNm(liveBotState.pendingBidIncreaseMaxMicrogonsPerSeat).format('0,0.00') }}.</template>
                  <template v-else-if="!bot.miningActivities && liveBotState?.pendingBidIncreaseMaxMicrogonsPerSeat === null">Lowering the submitted maximum.</template>
                  If this is taking longer than expected, check your bot’s connection in the Server menu.
                </template>
                <template v-else-if="bidFeedback === 'reconnecting'">Reconnecting to the bot to refresh your current bid range.</template>
                <template v-else-if="bidFeedback === 'closed'">The auction is closed for this frame.</template>
                <template v-else-if="bidFeedback === 'max-bid-too-low'">
                  You need {{ numeral(miningGoalShortfall).format('0,0') }} more mining {{ miningGoalShortfall === 1 ? 'seat' : 'seats' }} to reach your <template v-if="config.miningGoals.type === 'MinPercent'">{{ config.miningGoals.percent }}% </template><template v-if="config.miningGoals.period === 'Day'">daily </template>goal.
                  Your maximum bid is too low to win more mining seats.
                  <template v-if="lowestWinningBidMaximum !== null">
                    To raise your maximum bid above {{ currency.symbol }}{{ microgonToMoneyNm(lowestWinningBidMaximum).format('0,0.00') }}, adjust your minimum 10-day return or growth assumptions in Settings.
                  </template>
                  <template v-else>Adjust your minimum 10-day return or growth assumptions in Settings to raise your maximum bid.</template>
                </template>
                <template v-else-if="bidFeedback !== 'idle'">Waiting for complete current bid data. Missing information is not treated as zero bids.</template>
                <template v-if="bidFeedback !== 'closed' && bidFeedback !== 'loading' && bidFeedback !== 'reconnecting' && !pendingBidRange && !mySubmittedBidRange && displayedBidRange">
                  <template v-if="botBidRange"> Showing your bot’s low and high bid limits.</template>
                  <template v-else> Showing the last-known complete bid range.</template>
                </template>
                <template v-if="bidTransaction"> Status last checked at block #{{ numeral(bidTransaction.observedAtBlock).format('0,0') }}.</template>
              </template>
            </Tooltip>
          </div>
          <button type="button" aria-label="View estimated revenue per mining seat" @click="seatValueView = 'value'" class="col-span-3 flex min-w-0 cursor-pointer flex-col items-center justify-center gap-y-1 px-3 py-2 hover:bg-argon-20">
            <span class="text-base font-normal text-gray-500">Estimated Seat Value</span>
            <span data-testid="MiningDashboard.currentValue" class="text-argon-600 font-mono text-lg font-bold">
              <template v-if="currentBiddingProjection">{{ currency.symbol }}{{ microgonToMoneyNm(currentBiddingProjection.rewardProjection.totalMicrogons).format('0,0.00') }}</template>
              <template v-else>--</template>
            </span>
          </button>
        </div>
      </section>

      <section box data-testid="MiningDashboard.biddingBot" class="flex min-h-0 flex-1 flex-col px-2 text-center">
        <div class="flex min-h-0 flex-1 px-3 pt-2 pb-1">
          <MiningSeats
            isLiveFrame
            :frameId="currentFrame.id"
            :lastBlockMinerAddress="lastBlockMinerAddress"
            :frameSlots="frameSlots" />
        </div>
      </section>

      <RecentBlocks :frameSlots="frameSlots" />
    </div>
    <CapitalCollectedOverlay v-if="showRevenueOverlay" :isOpen="true" :frames="myMiningSeats.frames" :cohorts="myMiningSeats.miningCohorts" :latestFrameId="myMiningSeats.latestFrameId" :isLoaded="myMiningSeats.isLoaded" :isHistoricalMetricsPending="isHistoricalMetricsPending" :hasHistoryError="hasHistoricalMetricsError" @close="showRevenueOverlay = false" />
    <MiningReturnsOverlay v-if="showReturnsOverlay" :isOpen="true" :chart="revenueChart" :hasHistoryError="hasHistoricalMetricsError" @inspectFrame="inspectedFrameId = $event" @close="showReturnsOverlay = false" />
    <MiningCapitalInvestedOverlay v-if="showCapitalInvestedOverlay" :isOpen="true" @close="showCapitalInvestedOverlay = false" />
    <MiningPriceHistoryOverlay v-if="showPriceHistoryOverlay" :isOpen="true" :frameId="currentFrame.id" :currentPrice="lowestWinningBid" @close="showPriceHistoryOverlay = false" />
    <MiningHighBidOverlay v-if="showHighBidOverlay" :isOpen="true" :frameId="currentFrame.id" :submittedMaximumBid="mySubmittedBidMaximum" :minimumBid="minimumHighBid" :minimumLowBid="minimumLowBid" :auction="liveBotState?.auctionSnapshot" :availableCapital="wallets.isLoaded ? availableMiningCapital : undefined" @close="showHighBidOverlay = false" />
    <MiningSeatValueOverlay v-if="seatValueView" :isOpen="true" :projection="currentBiddingProjection?.rewardProjection" :currentPrice="currentPrice" :showReturns="seatValueView === 'return'" :returns="expectedReturn" @close="seatValueView = undefined" />
  </TooltipProvider>
</template>

<script lang="ts">
import * as Vue from 'vue';
import Returns from '../../components/Returns.vue';
import type { IHistoryFile, IMiningFrameDetail } from '@argonprotocol/apps-core';
import type { IChartItem } from '../../interfaces/IChartItem.ts';
import type { IFinancialGroupSummary, IFinancialReturnSummary } from '../../interfaces/IFinancialPosition.ts';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import utc from 'dayjs/plugin/utc';

// Keep dashboard state warm across unmounts so switching tabs doesn't cold-start the view.
const chartItems = Vue.ref<IChartItem[]>([]);
const frameDetail = Vue.ref<IMiningFrameDetail | null>(null);
const historicalFrameDetailByFrameId = new Map<number, IMiningFrameDetail>();
const pendingFrameDetailByFrameId = new Map<number, Promise<IMiningFrameDetail>>();
let frameDetailRequestId = 0;
const lastCompleteMiningMetrics = Vue.shallowRef<{
  owner: object;
  account: string;
  completedSeatCount: number;
  financialGroup: IFinancialGroupSummary;
} | null>(null);

dayjs.extend(relativeTime);
dayjs.extend(utc);
</script>

<script setup lang="ts">
import { watchDebounced } from '@vueuse/core';
import { BigNumber } from 'bignumber.js';
import {
  annualizeCompoundedReturn,
  annualizeSimpleReturn,
  BiddingCalculator,
  Mining,
  NetworkConfig,
  MoveFrom,
  MoveTo,
} from '@argonprotocol/apps-core';
import { getMyMiningSeats } from '../../stores/myMiningSeats.ts';
import { getCurrency } from '../../stores/currency.ts';
import numeral, { createNumeralHelpers } from '../../lib/numeral.ts';
import { MICROGONS_PER_ARGON, MICRONOTS_PER_ARGONOT } from '../../lib/Currency.ts';
import { TICK_MILLIS } from '../../lib/Env.ts';
import basicEmitter from '../../emitters/basicEmitter.ts';
import RecentBlocks from './components/RecentBlocks.vue';
import { ArrowPathIcon, ExclamationTriangleIcon } from '@heroicons/vue/24/outline';
import { TooltipProvider, TooltipRoot, TooltipTrigger, TooltipContent, TooltipArrow, TooltipPortal } from 'reka-ui';
import { useFloatingZIndex } from '../../overlays/helpers/OverlayZIndex.ts';
import CountdownClock from '../../components/CountdownClock.vue';
import MiningSeats from './components/MiningSeats.vue';
import {
  getBlockWatch,
  getMainchainClient,
  getMining,
  getMiningFrames,
  getMiningBotSubaccountCount,
  getBiddingCalculator,
} from '../../stores/mainchain.ts';
import { getBot } from '../../stores/startup.ts';
import { getConfig } from '../../stores/config.ts';
import { getMoveCapital, getWalletKeys, useWallets } from '../../stores/wallets.ts';
import { useFinancials } from '../../stores/financials.ts';
import MiningIcon from '../../assets/mining.svg?component';
import ServerConnectionStatus from '../../components/ServerConnectionStatus.vue';
import MiningCapitalInvestedOverlay from '../../overlays/mining/MiningCapitalInvestedOverlay.vue';
import { useMiningCapital } from '../../stores/miningCapital.ts';
import { useBasics } from '../../stores/basics.ts';
import type { BotWsClient } from '../../lib/BotWsClient.ts';
import CapitalCollectedOverlay from '../../overlays/mining/CapitalCollectedOverlay.vue';
import MiningReturnsOverlay from '../../overlays/mining/MiningReturnsOverlay.vue';
import MiningPriceHistoryOverlay from '../../overlays/mining/MiningPriceHistoryOverlay.vue';
import MiningHighBidOverlay from '../../overlays/mining/MiningHighBidOverlay.vue';
import MiningSeatValueOverlay from '../../overlays/mining/MiningSeatValueOverlay.vue';
import Tooltip from '../../components/Tooltip.vue';

const myMiningSeats = getMyMiningSeats();
const currency = getCurrency();
const bot = getBot();
const config = getConfig();
const blockWatch = getBlockWatch();
const mining = getMining();
const miningFrames = getMiningFrames();
const wallets = useWallets();
const moveCapital = getMoveCapital();
const walletKeys = getWalletKeys();
const financials = useFinancials();
const miningCapital = useMiningCapital();
const floatingZIndex = useFloatingZIndex();
const biddingCalculator = getBiddingCalculator();
const basics = useBasics();

const { microgonToArgonNm, microgonToMoneyNm, micronotToArgonotNm } = createNumeralHelpers(currency);

const showCapitalInvestedOverlay = Vue.ref(false);
const showRevenueOverlay = Vue.ref(false);
const showReturnsOverlay = Vue.ref(false);
const showPriceHistoryOverlay = Vue.ref(false);
const showHighBidOverlay = Vue.ref(false);
const seatValueView = Vue.ref<'value' | 'return'>();

function openHighBidOverlay() {
  showHighBidOverlay.value = true;
}

basicEmitter.on('openMiningHighBidOverlay', openHighBidOverlay);
Vue.onScopeDispose(() => basicEmitter.off('openMiningHighBidOverlay', openHighBidOverlay));

const hasHistoricalMetricsError = Vue.computed(() => Boolean(bot.state?.historyError || bot.historicalDbError));
const isHistoricalMetricsPending = Vue.computed(
  () =>
    Boolean(bot.state?.isSyncing) ||
    hasHistoricalMetricsError.value ||
    Boolean(bot.state?.oldestFrameIdToSync && bot.historicalDbProgress === null) ||
    (bot.historicalDbProgress !== null && bot.historicalDbProgress < 100),
);
const historicalMetricsProgress = Vue.computed(() => bot.syncProgress);
const currentFrame = Vue.computed(() => ({
  id: myMiningSeats.latestFrameId,
  firstTick:
    myMiningSeats.frames.find(frame => frame.id === myMiningSeats.latestFrameId)?.firstTick ??
    miningFrames.framesById?.[myMiningSeats.latestFrameId]?.frameStartTick ??
    0,
}));

const lastBlockMinerAddress = Vue.ref<string>();
const liveAuctionCloseTick = Vue.ref<{ frameId: number; tick: number } | null>(null);

let foregroundRefreshPromise: Promise<void> | null = null;
let stopBestBlockSubscription: (() => void) | null = null;

const isBotConnectionAvailable = Vue.ref<boolean>();
const liveBotState = Vue.computed(() => {
  if (!bot.isReady || bot.state?.currentFrameId !== myMiningSeats.latestFrameId) return;
  return bot.state;
});
const activeBiddingState = Vue.computed(() => {
  const state = liveBotState.value;
  if (!myMiningSeats.isLoaded || bot.isSyncing || !state?.isBiddingOpen) return;
  if (isBotConnectionAvailable.value === false) return;
  if (state.currentFrameId !== miningFrames.currentFrameId) return;
  return state;
});
const biddingReductionReason = Vue.computed(() => activeBiddingState.value?.maxSeatsReductionReason);
const finalizedFrameId = Vue.computed(() => {
  return bot.state?.finalizedFrameId ?? 0;
});
const currentFrameDetail = Vue.computed(() => {
  if (frameDetail.value?.frameId === myMiningSeats.latestFrameId) return frameDetail.value;
  return null;
});
const auctionBids = Vue.computed(() => {
  if (liveBotState.value?.currentAuctionSeatCount !== undefined) return liveBotState.value.winningBids;
  return currentFrameDetail.value?.winningBids;
});
const ourBidAddresses = Vue.shallowRef<Set<string>>();
const myAuctionBids = Vue.computed(() => {
  const bids = auctionBids.value;
  if (!bids) return;
  if (liveBotState.value?.currentAuctionSeatCount !== undefined) {
    if (liveBotState.value.botLastActiveBlockNumber === 0) return;
    return bids.filter(bid => typeof bid.subAccountIndex === 'number');
  }
  const addresses = ourBidAddresses.value;
  if (!addresses) return;
  return bids.filter(bid => addresses.has(bid.address));
});
const myWinningBidCount = Vue.computed(() => myAuctionBids.value?.length);
const hasUnderfundedBid = Vue.computed(
  () =>
    activeBiddingState.value?.winningBids.some(
      bid =>
        typeof bid.subAccountIndex === 'number' &&
        bid.maxMicrogonsPerSeat !== undefined &&
        bid.fundedMaxMicrogonsPerSeat !== undefined &&
        bid.fundedMaxMicrogonsPerSeat < bid.maxMicrogonsPerSeat,
    ) ?? false,
);

const miningGoalShortfall = Vue.computed(() => {
  const bids = myAuctionBids.value;
  if (!bids || isBotConnectionAvailable.value === false) return;

  const goal = config.miningGoals;
  let ownedSeats: number;
  let totalSeats: number | undefined;
  if (goal.period === 'Day') {
    ownedSeats = bids.length;
    totalSeats = liveBotState.value?.currentAuctionSeatCount ?? currentFrameDetail.value?.auctionSeatCount;
  } else {
    const detail = currentFrameDetail.value;
    if (!detail?.slots.length) return;
    const addresses = new Set<string>();
    for (const slot of detail.slots) {
      for (const seat of slot.seats) {
        if (seat.miner?.isOurs) addresses.add(seat.miner.address);
      }
    }
    for (const bid of bids) addresses.add(bid.address);
    ownedSeats = addresses.size;
    totalSeats = myMiningSeats.frames.find(frame => frame.id === detail.frameId)?.allMinersCount;
  }

  if (goal.type === 'Min') return Math.max(0, goal.count - ownedSeats);
  if (totalSeats === undefined || totalSeats <= 0) return;
  const requiredSeats = new BigNumber(goal.percent)
    .times(totalSeats)
    .dividedBy(100)
    .integerValue(BigNumber.ROUND_CEIL)
    .toNumber();
  return Math.max(0, requiredSeats - ownedSeats);
});
const hasPendingBidSubmission = Vue.computed(() => {
  const state = liveBotState.value;
  return Boolean(
    isBotConnectionAvailable.value &&
      state?.isBiddingOpen &&
      (state.isBidInProgress || (state.lastBid && !state.lastBid.isFinalized)),
  );
});
let observedBotClient: BotWsClient | undefined;

Vue.watch(
  [() => bot.isReady, () => Boolean(bot.state)],
  async ([isReady, hasState], _previous, onCleanup) => {
    let active = true;
    let unsubscribe: VoidFunction | undefined;
    onCleanup(() => {
      active = false;
      unsubscribe?.();
      observedBotClient = undefined;
      isBotConnectionAvailable.value = undefined;
    });
    if (!isReady || !hasState) return;

    try {
      // A ready bot with published state already has a client; this does not start another connection or read.
      const client = await bot.getClient();
      if (!active) return;
      observedBotClient = client;
      isBotConnectionAvailable.value = client.connectDeferred.isResolved;
      unsubscribe = client.events.on('ws:disconnected', () => {
        isBotConnectionAvailable.value = false;
      });
    } catch {
      if (active) isBotConnectionAvailable.value = false;
    }
  },
  { immediate: true },
);
Vue.watch(
  () => bot.state,
  () => {
    // Reconnect alone cannot revive stale pending flags; wait for a newly published snapshot.
    if (observedBotClient) isBotConnectionAvailable.value = observedBotClient.connectDeferred.isResolved;
  },
);

const mySubmittedBidRange = Vue.computed(() => {
  const submitted = liveBotState.value?.submittedBidRange;
  if (submitted !== undefined) return submitted ?? undefined;
  let minimum: bigint | null = null;
  let maximum: bigint | null = null;
  for (const bid of myAuctionBids.value ?? []) {
    if (bid.microgonsPerSeat === undefined || bid.fundedMaxMicrogonsPerSeat === undefined) return;
    if (minimum === null || bid.microgonsPerSeat < minimum) minimum = bid.microgonsPerSeat;
    if (maximum === null || bid.fundedMaxMicrogonsPerSeat > maximum) maximum = bid.fundedMaxMicrogonsPerSeat;
  }
  if (minimum === null || maximum === null) return;
  return { minimum, maximum };
});

const mySubmittedBidMaximum = Vue.computed(() => {
  const submitted = liveBotState.value?.submittedBidRange;
  if (submitted !== undefined) return submitted?.maximum;

  // A standing bid's maximum can exceed the funding coverage shown in the dashboard range.
  let maximum: bigint | undefined;
  for (const bid of myAuctionBids.value ?? []) {
    const bidMaximum = bid.maxMicrogonsPerSeat;
    if (bidMaximum === undefined) return;
    if (maximum === undefined || bidMaximum > maximum) maximum = bidMaximum;
  }
  return maximum;
});

const lastKnownBidRange = Vue.shallowRef<{
  frameId: number;
  account: string;
  range: NonNullable<typeof mySubmittedBidRange.value>;
}>();
Vue.watch(
  [mySubmittedBidRange, myWinningBidCount],
  ([range, count]) => {
    if (range)
      lastKnownBidRange.value = { frameId: currentFrame.value.id, account: wallets.miningBotWallet.address, range };
    else if (count === 0 || liveBotState.value?.submittedBidRange === null) lastKnownBidRange.value = undefined;
  },
  { immediate: true },
);
const serverBidActivity = Vue.computed(() => {
  const activity = bot.miningActivities?.bid;
  return activity?.frameId === currentFrame.value.id ? activity : undefined;
});
const bidTransaction = Vue.computed(() => serverBidActivity.value?.transactions?.at(-1));
const bidSubmissionFundingBlocker = Vue.computed(() => {
  const reason = biddingReductionReason.value;
  if (reason !== 'insufficient-argon-balance' && reason !== 'insufficient-argonot-balance') return;
  if (myWinningBidCount.value !== 0 && serverBidActivity.value?.status !== 'pending') return;
  // Current bots publish actual attempts separately from the broader evaluation-in-progress flag.
  if (!bot.miningActivities && hasPendingBidSubmission.value) return;
  const transaction = bidTransaction.value;
  if (transaction?.status === 'pending' || transaction?.status === 'in-block') return;
  return reason;
});
const pendingLowBidAmount = Vue.computed(() => {
  const activity = serverBidActivity.value;
  if (activity?.kind === 'increasing-low-bid' && activity.from !== undefined && activity.target !== undefined)
    return activity.target - activity.from;
});
const miningCapitalChange = Vue.computed(() => {
  const transfer = moveCapital.data.latestAllocationChange ?? moveCapital.data.pendingAllocationChange;
  const operation = transfer?.tx.metadataJson.allocationChange;
  if (operation?.wallets && operation.wallets.allocatedAddress !== wallets.miningBotWallet.address) return;
  if (
    !operation?.legs.some(
      leg =>
        (leg.moveTo === MoveTo.MiningBot || leg.moveFrom === MoveFrom.MiningBot) &&
        ((leg.assetsToMove.ARGN ?? 0n) > 0n || (leg.assetsToMove.ARGNOT ?? 0n) > 0n),
    )
  )
    return;
  return transfer;
});
const isCapitalChangeAwaitingNotice = Vue.computed(() => {
  if (!bot.miningActivities) return false;
  const activity = bot.miningActivities.capital;
  const operation = miningCapitalChange.value?.tx.metadataJson.allocationChange;
  return (
    !!operation &&
    operation.id !== activity?.allocationId &&
    operation.miningActivityRevision === (activity?.revision ?? 0)
  );
});
const capitalChangeError = Vue.computed(() => {
  const error = moveCapital.data.allocationError;
  const capital = miningCapitalChange.value;
  if (!error || !capital?.hasFailedPostProcessing) return;
  const activity = bot.miningActivities?.capital;
  if (
    bot.miningActivities &&
    activity?.allocationId !== capital.tx.metadataJson.allocationChange?.id &&
    !isCapitalChangeAwaitingNotice.value
  )
    return;
  return error;
});
const capitalFeedback = Vue.computed<
  'idle' | 'updating' | 'failed' | 'insufficient-argon-balance' | 'insufficient-argonot-balance'
>(() => {
  if (moveCapital.data.isPreparingAllocation) return 'updating';
  if (capitalChangeError.value) return 'failed';
  const capital = miningCapitalChange.value;
  if (bot.miningActivities && !isCapitalChangeAwaitingNotice.value) {
    const activity = bot.miningActivities.capital;
    if (activity?.status === 'pending') return 'updating';
  } else if (capital) {
    if (moveCapital.data.pendingAllocationChange) return 'updating';
  }
  if (bidSubmissionFundingBlocker.value) return bidSubmissionFundingBlocker.value;
  const shortfall = capitalShortfall.value;
  if (shortfall) {
    if (shortfall.microgons > 0n) return 'insufficient-argon-balance';
    if (shortfall.micronots > 0n) return 'insufficient-argonot-balance';
    return 'idle';
  }
  if (hasUnderfundedBid.value) return 'insufficient-argon-balance';
  const reason = biddingReductionReason.value;
  if (
    miningGoalShortfall.value &&
    (reason === 'insufficient-argon-balance' || reason === 'insufficient-argonot-balance')
  )
    return reason;
  return 'idle';
});
const isCapitalFeedbackWarning = Vue.computed(
  () =>
    capitalFeedback.value === 'failed' ||
    capitalFeedback.value === 'insufficient-argon-balance' ||
    capitalFeedback.value === 'insufficient-argonot-balance',
);
const isCapitalTooltipOpen = Vue.ref(false);

type BidFeedback =
  | 'idle'
  | 'loading'
  | 'saving'
  | 'save-failed'
  | 'increasing-low-bid'
  | 'higher-bid'
  | 'lower-bid'
  | 'updating'
  | 'reconnecting'
  | 'closed'
  | 'out-of-range'
  | 'max-bid-too-low';
const bidFeedback = Vue.computed<BidFeedback>(() => {
  const state = liveBotState.value;
  if (isBotConnectionAvailable.value === false) return 'reconnecting';
  if (state && !state.isBiddingOpen && serverBidActivity.value?.status !== 'pending') return 'closed';
  if (serverBidActivity.value?.error) return 'save-failed';
  const projection = auctionSeatProjection.value;
  const transaction = bidTransaction.value;
  const isSubmitting = bot.miningActivities
    ? transaction?.status === 'pending' || transaction?.status === 'in-block'
    : hasPendingBidSubmission.value;
  if (
    !isSubmitting &&
    myWinningBidCount.value === 0 &&
    projection?.estimatedSeats === 0 &&
    projection.addSeatBid !== undefined
  )
    return 'out-of-range';
  if (bidSubmissionFundingBlocker.value) return 'idle';
  if (bot.miningActivities) {
    const activity = serverBidActivity.value;
    if (activity?.status === 'pending') {
      if (
        (activity.kind === 'increasing-high-bid' || activity.kind === 'decreasing-high-bid') &&
        (transaction?.kind === 'bid' || transaction?.kind === 'reveal')
      )
        return 'updating';
      if (activity.kind === 'increasing-low-bid') return 'increasing-low-bid';
      if (activity.kind === 'increasing-high-bid') return 'higher-bid';
      if (activity.kind === 'decreasing-high-bid') return 'lower-bid';
      if (activity.kind === 'updating-settings') return 'saving';
      return 'updating';
    }
  }

  if (!bot.miningActivities && hasPendingBidSubmission.value) {
    if (myWinningBidCount.value) {
      if (state?.pendingBidIncreaseMaxMicrogonsPerSeat === null) return 'lower-bid';
      if (state?.pendingBidIncreaseMaxMicrogonsPerSeat !== undefined) return 'higher-bid';
      const maximum = state?.maximumBidMicrogonsPerSeat;
      if (
        maximum !== undefined &&
        myAuctionBids.value?.some(bid => bid.maxMicrogonsPerSeat !== undefined && bid.maxMicrogonsPerSeat < maximum)
      )
        return 'higher-bid';
    }
    return 'updating';
  }
  if (miningGoalShortfall.value && biddingReductionReason.value === 'max-bid-too-low') return 'max-bid-too-low';
  if (myWinningBidCount.value === undefined || (myWinningBidCount.value > 0 && !mySubmittedBidRange.value))
    return 'loading';
  return 'idle';
});
const pendingBidRange = Vue.computed(() =>
  bidFeedback.value === 'updating' ? liveBotState.value?.pendingBidRange : undefined,
);
const botBidRange = Vue.computed(() => {
  if (myWinningBidCount.value !== 0) return;
  const state = liveBotState.value;
  const auction = state?.auctionSnapshot;
  if (!auction || auction.frameId !== currentFrame.value.id || state?.maximumBidMicrogonsPerSeat === undefined) return;
  return { minimum: auction.minimumBid, maximum: state.maximumBidMicrogonsPerSeat };
});
const displayedBidRange = Vue.computed(() => {
  if (pendingBidRange.value) return pendingBidRange.value;
  if (mySubmittedBidRange.value) return mySubmittedBidRange.value;
  const previous = lastKnownBidRange.value;
  if (previous?.frameId === currentFrame.value.id && previous.account === wallets.miningBotWallet.address)
    return previous.range;
  return botBidRange.value;
});
const pendingHighBidChange = Vue.computed(() => {
  if (bot.miningActivities) {
    const activity = serverBidActivity.value;
    if (activity?.from !== undefined && activity.target !== undefined)
      return activity.target > activity.from ? activity.target - activity.from : activity.from - activity.target;
    return;
  }
  const state = liveBotState.value;
  const range = mySubmittedBidRange.value;
  if (!state || !range) return;
  if (bidFeedback.value === 'higher-bid') {
    const maximum = state.pendingBidIncreaseMaxMicrogonsPerSeat;
    if (maximum !== undefined && maximum !== null && maximum > range.maximum) return maximum - range.maximum;
  }
  if (bidFeedback.value === 'lower-bid' && state.maximumBidMicrogonsPerSeat !== undefined) {
    // A submitted maximum cannot fall below a bid that has already been paid.
    let maximum = state.maximumBidMicrogonsPerSeat;
    for (const bid of myAuctionBids.value ?? []) {
      if (bid.microgonsPerSeat !== undefined && bid.microgonsPerSeat > maximum) maximum = bid.microgonsPerSeat;
    }
    if (maximum < range.maximum) return range.maximum - maximum;
  }
});
const isBidFeedbackBusy = Vue.computed(
  () =>
    (bidTransaction.value?.verificationFailures ?? 0) < 5 &&
    ['saving', 'increasing-low-bid', 'higher-bid', 'lower-bid', 'updating'].includes(bidFeedback.value),
);
const isBidFeedbackError = Vue.computed(() => bidFeedback.value === 'save-failed');
const isBidFeedbackWarning = Vue.computed(
  () => bidFeedback.value === 'max-bid-too-low' || bidFeedback.value === 'out-of-range',
);
const isBidTooltipOpen = Vue.ref(false);

const lowestWinningBid = Vue.computed<bigint | null>(() => {
  let minimum: bigint | null = null;
  for (const bid of auctionBids.value ?? []) {
    if (bid.microgonsPerSeat === undefined) return null;
    if (minimum === null || bid.microgonsPerSeat < minimum) minimum = bid.microgonsPerSeat;
  }
  return minimum;
});

const minimumHighBid = Vue.computed(() => {
  let minimum = lowestWinningBid.value ?? 0n;
  for (const bid of myAuctionBids.value ?? []) {
    if (bid.microgonsPerSeat !== undefined && bid.microgonsPerSeat > minimum) minimum = bid.microgonsPerSeat;
  }
  return minimum;
});

const minimumLowBid = Vue.computed(() => {
  let minimum: bigint | null = null;
  for (const bid of myAuctionBids.value ?? []) {
    if (bid.microgonsPerSeat !== undefined && (minimum === null || bid.microgonsPerSeat < minimum)) {
      minimum = bid.microgonsPerSeat;
    }
  }
  return minimum ?? (lowestWinningBid.value ?? 0n) + 10_000n;
});

const lowestWinningBidMaximum = Vue.computed<bigint | null>(() => {
  let minimum: bigint | null = null;
  for (const bid of auctionBids.value ?? []) {
    if (bid.fundedMaxMicrogonsPerSeat === undefined) return null;
    if (minimum === null || bid.fundedMaxMicrogonsPerSeat < minimum) minimum = bid.fundedMaxMicrogonsPerSeat;
  }
  return minimum;
});

const bidIncrementMicrogons = Vue.ref<bigint>();
const currentPrice = Vue.computed<bigint | null>(() => {
  if (myWinningBidCount.value === undefined) return null;
  if (myWinningBidCount.value > 0) return lowestWinningBid.value;
  const maximum = lowestWinningBidMaximum.value;
  const increment = bidIncrementMicrogons.value;
  if (maximum === null || increment === undefined) return null;
  return maximum + increment;
});

const clientBiddingProjection = Vue.shallowRef<{
  frameId: number;
  bidMicrogonsPerSeat: bigint | null;
  auctionSeatCount: number;
  estimatedTransactionFee: bigint;
  rewardProjection: BiddingCalculator['rewardProjection'];
  expectedReturn?: Pick<IFinancialReturnSummary, 'percent' | 'apr' | 'apy'>;
}>();
const currentBiddingProjection = Vue.computed(() =>
  clientBiddingProjection.value?.frameId === currentFrame.value.id ? clientBiddingProjection.value : undefined,
);
const auctionSeatCount = Vue.computed(
  () =>
    liveBotState.value?.currentAuctionSeatCount ??
    currentFrameDetail.value?.auctionSeatCount ??
    currentBiddingProjection.value?.auctionSeatCount,
);
const miningWalletBlock = Vue.shallowRef(wallets.argonWallets.bestBlock);
const unsubscribeWalletSync = wallets.argonWallets.events.on('sync:best', block => {
  miningWalletBlock.value = block;
});
Vue.onScopeDispose(unsubscribeWalletSync);

const availableMiningCapital = Vue.computed(() => {
  const allocation = moveCapital.data.allocationSnapshot;
  const wallet = wallets.miningBotWallet;
  const balanceBlock = wallets.argonWallets.miningBotWallet.latestBalanceChange?.block;
  const walletBlockNumber = Math.max(miningWalletBlock.value?.blockNumber ?? -1, balanceBlock?.blockNumber ?? -1);
  if (
    allocation?.sourceAddress === wallets.defaultArgonWallet.address &&
    allocation.allocatedAddress === wallet.address &&
    allocation.blockNumber > walletBlockNumber
  ) {
    return {
      microgons: allocation.allocatedBalance.availableMicrogons,
      micronots: allocation.allocatedBalance.availableMicronots,
    };
  }
  return { microgons: wallet.availableMicrogons, micronots: wallet.availableMicronots };
});
const showAvailableCapitalDecimals = Vue.computed(
  () =>
    availableMiningCapital.value.microgons < BigInt(1_000 * MICROGONS_PER_ARGON) &&
    availableMiningCapital.value.micronots < BigInt(1_000 * MICRONOTS_PER_ARGONOT),
);
const auctionSeatProjection = Vue.computed(() => {
  const state = activeBiddingState.value;
  const auction = state?.auctionSnapshot;
  const projection = currentBiddingProjection.value;
  if (!auction || auction.frameId !== currentFrame.value.id || !projection) return;
  const maximumBid = mySubmittedBidMaximum.value ?? state.maximumBidMicrogonsPerSeat;
  if (maximumBid === undefined) return;
  let submittedMaximum = 0n;
  for (const bid of state.winningBids) {
    if (typeof bid.subAccountIndex !== 'number') continue;
    if (bid.maxMicrogonsPerSeat !== undefined && bid.maxMicrogonsPerSeat > submittedMaximum)
      submittedMaximum = bid.maxMicrogonsPerSeat;
  }
  return Mining.projectAuctionSeats({
    auction,
    capital: availableMiningCapital.value,
    maximumBid,
    minimumBid: auction.minimumBid,
    estimatedTransactionFee: projection.estimatedTransactionFee,
    submittedMaximum,
  });
});
const capitalShortfall = Vue.computed(() =>
  wallets.isLoaded ? auctionSeatProjection.value?.fundingShortfall : undefined,
);
const expectedReturn = Vue.computed(() => {
  const projection = currentBiddingProjection.value;
  if (projection?.bidMicrogonsPerSeat !== currentPrice.value) return;
  return projection?.expectedReturn;
});

let isBiddingProjectionSubscribed = true;

async function updateBiddingProjection() {
  try {
    const frameId = await biddingCalculator.data.loadedFrameIdPromise;
    if (
      !isBiddingProjectionSubscribed ||
      frameId === undefined ||
      frameId !== biddingCalculator.data.loadingFrameId ||
      frameId !== currentFrame.value.id
    )
      return;

    bidIncrementMicrogons.value = biddingCalculator.data.allowedBidIncrementMicrogons;

    const bid = currentPrice.value;
    const calculator = new BiddingCalculator(biddingCalculator.data, config.biddingRules);
    calculator.calculateBidAmounts();
    let expectedReturn: Pick<IFinancialReturnSummary, 'percent' | 'apr' | 'apy'> | undefined;
    if (bid !== null) {
      const percent = calculator.calculateTenDayYield(bid);
      const apr = annualizeSimpleReturn(percent / 100, 10);
      const apy = annualizeCompoundedReturn(percent / 100, 10);
      if (Number.isFinite(percent) && Number.isFinite(apr) && Number.isFinite(apy))
        expectedReturn = { percent, apr, apy };
    }
    clientBiddingProjection.value = {
      frameId,
      bidMicrogonsPerSeat: bid,
      auctionSeatCount: biddingCalculator.data.nextCohortSize,
      estimatedTransactionFee: biddingCalculator.data.estimatedTransactionFee,
      rewardProjection: calculator.rewardProjection,
      expectedReturn,
    };
  } catch (error) {
    console.warn('[Mining Dashboard] Bidding estimates are unavailable', error);
  }
}

Vue.watch(
  [
    () => config.biddingRules,
    () => liveBotState.value?.maximumBidMicrogonsPerSeat,
    currentPrice,
    () => currentFrame.value.id,
  ],
  () => {
    if (biddingCalculator.data.loadingFrameId === currentFrame.value.id) void updateBiddingProjection();
  },
  { deep: true },
);

const biddingCalculatorSubscription = biddingCalculator.onLoad(updateBiddingProjection);
Vue.onUnmounted(() => {
  isBiddingProjectionSubscribed = false;
  biddingCalculatorSubscription.unsubscribe();
});

const countdownAuctionCloseAt = Vue.computed(() => {
  const auctionCloseTick = currentFrameDetail.value?.auctionCloseTick ?? null;
  if (auctionCloseTick) return null;

  const expectedAuctionCloseTick =
    liveAuctionCloseTick.value?.frameId === currentFrame.value.id
      ? liveAuctionCloseTick.value.tick
      : (currentFrameDetail.value?.expectedAuctionCloseTick ?? null);
  if (!expectedAuctionCloseTick) return null;

  return dayjs.utc(expectedAuctionCloseTick * TICK_MILLIS);
});

Vue.watchEffect(() => {
  const liveAuction = liveBotState.value;
  const isInitializingLiveAuction =
    liveAuction?.currentAuctionSeatCount !== undefined && liveAuction.botLastActiveBlockNumber === 0;
  let lowestBidMicrogons = lowestWinningBid.value;
  if (!isInitializingLiveAuction && auctionBids.value?.length === 0) lowestBidMicrogons = 0n;

  basics.miningAuction = {
    frameId: currentFrame.value.id,
    lowestBidMicrogons,
    auctionCloseTick: currentFrameDetail.value?.auctionCloseTick,
    expectedAuctionCloseTick:
      liveAuctionCloseTick.value?.frameId === currentFrame.value.id
        ? liveAuctionCloseTick.value.tick
        : currentFrameDetail.value?.expectedAuctionCloseTick,
  };
});

function formatBidAmount(microgons: bigint | null): string {
  if (microgons === null) return '---';
  return `${currency.symbol}${microgonToMoneyNm(microgons).formatIfElse('<100', '0,0.00', '0,0')}`;
}

const miningFinancialGroup = Vue.computed(() => {
  return financials.financialPositionAggregate.groupSummaries.mining;
});

const completedSeatCount = Vue.computed(() =>
  myMiningSeats.miningCohorts
    .filter(cohort => cohort.id + NetworkConfig.framesPerCohort <= myMiningSeats.latestFrameId)
    .reduce((total, cohort) => total + cohort.seatCountWon, 0),
);

Vue.watchEffect(
  () => {
    if (!bot.isReady || !myMiningSeats.isLoaded || isHistoricalMetricsPending.value) return;
    lastCompleteMiningMetrics.value = {
      owner: bot,
      account: wallets.miningBotWallet.address,
      completedSeatCount: completedSeatCount.value,
      financialGroup: {
        ...miningFinancialGroup.value,
        returnSummary: { ...miningFinancialGroup.value.returnSummary },
      },
    };
  },
  { flush: 'sync' },
);

const visibleMiningMetrics = Vue.computed(() => {
  if (!isHistoricalMetricsPending.value) {
    return { completedSeatCount: completedSeatCount.value, financialGroup: miningFinancialGroup.value };
  }
  const lastComplete = lastCompleteMiningMetrics.value;
  return lastComplete?.owner === bot && lastComplete.account === wallets.miningBotWallet.address ? lastComplete : null;
});

const totalBlocksMined = Vue.computed(() => {
  return myMiningSeats.frames.reduce((sum, frame) => sum + frame.blocksMinedTotal, 0);
});

const currentFrameStartDate = Vue.computed(() => {
  if (!currentFrame.value.firstTick) {
    return '-----';
  }
  const date = dayjs.utc(currentFrame.value.firstTick * TICK_MILLIS);
  return date.local().format('MMMM D, h:mm A');
});

const currentFrameEndDate = Vue.computed(() => {
  if (!currentFrame.value.firstTick) return '-----';
  const frameEndTick = miningFrames.getTickEnd(currentFrame.value.id);
  if (!frameEndTick) {
    return '-----';
  }
  const date = dayjs.utc(frameEndTick * TICK_MILLIS);
  return date.local().add(1, 'minute').format('MMMM D, h:mm A');
});

function loadChartData() {
  let isFiller = true;
  const items: IChartItem[] = [];
  for (const [index, frame] of myMiningSeats.frames.entries()) {
    if (isFiller && frame.seatCountActive > 0) {
      isFiller = false;
    }
    const item: IChartItem = {
      id: frame.id,
      date: frame.date,
      earningsToDateMicrogons: frame.earningsToDateMicrogons,
      isFiller,
      previous: items[index - 1],
      next: undefined,
    };

    items.push(item);
  }

  for (const [index, item] of items.entries()) {
    item.next = items[index + 1];
  }

  chartItems.value = items;
}

const chartFramesById = Vue.computed(() => Object.fromEntries(myMiningSeats.frames.map(frame => [frame.id, frame])));
const inspectedFrameId = Vue.ref<number>();
const inspectedHistoricalDetail = Vue.shallowRef<IMiningFrameDetail>();
const inspectedFrameDetail = Vue.computed(() => {
  if (inspectedFrameId.value === myMiningSeats.latestFrameId) return currentFrameDetail.value;
  const cached = historicalFrameDetailByFrameId.get(inspectedFrameId.value ?? -1);
  if (cached) return cached;
  if (inspectedHistoricalDetail.value?.frameId === inspectedFrameId.value) return inspectedHistoricalDetail.value;
});
Vue.watch(
  () => myMiningSeats.financialRevision,
  async () => {
    const subaccounts = await walletKeys.getMiningBotSubaccounts(await getMiningBotSubaccountCount());
    ourBidAddresses.value = new Set(Object.keys(subaccounts));
  },
  { immediate: true },
);

const bidHistoryByFrame = new Map<number, Promise<IHistoryFile>>();
const inspectedBidHistory = Vue.shallowRef<{ frameId: number; history: IHistoryFile }>();
Vue.watch([() => bot.state?.isSyncing, () => bot.state?.historyError], () => bidHistoryByFrame.clear());
const inspectedBidActivity = Vue.computed(() => {
  const record = inspectedBidHistory.value;
  const history = record?.frameId === inspectedFrameId.value ? record?.history : undefined;
  return Mining.summarizeBidHistory(history, inspectedFrameDetail.value?.totalBidCount);
});

const revenueChart = Vue.computed(() => ({
  chartItems: chartItems.value,
  frames: myMiningSeats.frames,
  latestFrameId: myMiningSeats.latestFrameId,
  isLoaded: myMiningSeats.isLoaded,
  isHistoricalMetricsPending: isHistoricalMetricsPending.value,
  frameDetail: inspectedFrameDetail.value ?? undefined,
  bidAddresses: ourBidAddresses.value,
  bidActivity: inspectedBidActivity.value,
}));

watchDebounced(
  [
    inspectedFrameId,
    () => bot.isReady,
    () => myMiningSeats.latestFrameId,
    () => bot.state?.lastBid?.isFinalized,
    () => bot.state?.isSyncing,
  ],
  async ([frameId], _previous, onCleanup) => {
    if (frameId === undefined || frameId < 1 || !bot.isReady) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });

    let detailRequest: Promise<IMiningFrameDetail | null>;
    if (frameId === myMiningSeats.latestFrameId) {
      detailRequest = Promise.resolve(currentFrameDetail.value);
    } else {
      detailRequest = loadFrameDetail(frameId);
    }

    const [historyResult, detailResult] = await Promise.allSettled([loadBidHistory(frameId), detailRequest]);
    if (cancelled || inspectedFrameId.value !== frameId) return;

    if (historyResult.status === 'fulfilled') {
      const history = historyResult.value;
      inspectedBidHistory.value = { frameId, history };
    } else {
      console.warn('[Mining Dashboard] Bid activity is unavailable', historyResult.reason);
    }

    if (detailResult.status === 'fulfilled') {
      inspectedHistoricalDetail.value = detailResult.value ?? undefined;
    } else {
      console.warn('[Mining Dashboard] Historical auction details are unavailable', detailResult.reason);
    }

    // Warm only the adjacent historical frames; shared requests also cover rapid arrow navigation.
    for (const adjacentFrameId of [frameId - 1, frameId + 1]) {
      if (!chartFramesById.value[adjacentFrameId] || adjacentFrameId >= myMiningSeats.latestFrameId) continue;
      void Promise.allSettled([loadBidHistory(adjacentFrameId), loadFrameDetail(adjacentFrameId)]);
    }
  },
  { debounce: 150 },
);

async function loadBidHistory(frameId: number): Promise<IHistoryFile> {
  const cached = bidHistoryByFrame.get(frameId);
  if (cached) return cached;

  const canCache = frameId < finalizedFrameId.value && !bot.state?.isSyncing && !bot.state?.historyError;
  const request = bot.getClient().then(client => client.fetch('/history', frameId + 1));
  bidHistoryByFrame.set(frameId, request);

  try {
    return await request;
  } catch (error) {
    if (bidHistoryByFrame.get(frameId) === request) bidHistoryByFrame.delete(frameId);
    throw error;
  } finally {
    if (!canCache && bidHistoryByFrame.get(frameId) === request) bidHistoryByFrame.delete(frameId);
  }
}

const frameSlots = Vue.computed(() => {
  return currentFrameDetail.value?.slots ?? [];
});

async function refreshDashboardFromForeground() {
  if (foregroundRefreshPromise) {
    await foregroundRefreshPromise;
    return;
  }

  foregroundRefreshPromise = (async () => {
    try {
      if (bot.isReady) {
        try {
          await bot.refreshState();
        } catch (error) {
          console.warn('[Mining Dashboard] Bot refresh failed during app resume', error);
        }
      }

      await myMiningSeats.refresh();

      await refreshLiveAuctionCloseTick(currentFrame.value.id);
      await refreshLiveFrameDetail();
    } catch (error) {
      console.error('[Mining Dashboard] Failed to refresh after app resume', error);
    } finally {
      foregroundRefreshPromise = null;
    }
  })();

  await foregroundRefreshPromise;
}

async function refreshLiveAuctionCloseTick(frameId: number): Promise<void> {
  try {
    const client = await getMainchainClient(false);
    const tick = await mining.fetchTickAtStartOfAuctionClosing(client);

    if (frameId !== myMiningSeats.latestFrameId) {
      return;
    }

    liveAuctionCloseTick.value = { frameId, tick };
  } catch (error) {
    console.error(`[Mining Dashboard] Failed to refresh live auction close tick for frame ${frameId}`, error);
  }
}

function onWindowFocus() {
  void refreshDashboardFromForeground();
}

function onVisibilityChange() {
  if (document.visibilityState !== 'visible') {
    return;
  }

  void refreshDashboardFromForeground();
}

async function loadFrameDetail(frameId: number): Promise<IMiningFrameDetail> {
  const canCacheFrame = frameId < myMiningSeats.latestFrameId && frameId <= finalizedFrameId.value;
  const cached = canCacheFrame ? historicalFrameDetailByFrameId.get(frameId) : null;
  if (cached) return cached;

  const pending = pendingFrameDetailByFrameId.get(frameId);
  if (pending) return pending;

  const request = (async () => {
    const detail = await bot.fetchMiningFrameDetail({ frameId, fundingAccountId: wallets.miningBotWallet.address });
    if (canCacheFrame) {
      historicalFrameDetailByFrameId.set(frameId, detail);
    }
    return detail;
  })().finally(() => {
    pendingFrameDetailByFrameId.delete(frameId);
  });

  pendingFrameDetailByFrameId.set(frameId, request);
  return request;
}

Vue.watch(() => myMiningSeats.frames, loadChartData, { deep: true });

Vue.watch(
  [() => myMiningSeats.latestFrameId, () => myMiningSeats.financialRevision, () => bot.isReady],
  () => {
    if (!myMiningSeats.latestFrameId) return;
    void refreshLiveFrameDetail();
  },
  { immediate: true },
);

async function refreshLiveFrameDetail() {
  const frameId = myMiningSeats.latestFrameId;
  const requestId = ++frameDetailRequestId;
  let hasFallbackDetail = false;

  if (liveAuctionCloseTick.value?.frameId !== frameId) {
    void refreshLiveAuctionCloseTick(frameId);
  }

  if (!bot.isReady && frameDetail.value?.frameId !== frameId) {
    void bot
      .fetchCurrentMiningFrameDetail({ frameId, fundingAccountId: wallets.miningBotWallet.address })
      .then(detail => {
        if (requestId !== frameDetailRequestId || myMiningSeats.latestFrameId !== frameId) {
          return;
        }
        if (frameDetail.value?.frameId === frameId) return;

        hasFallbackDetail = true;
        frameDetail.value = detail;
      })
      .catch(error => {
        console.error(`[Mining Dashboard] Failed to load live frame fallback for frame ${frameId}`, error);
      });
  }

  try {
    const detail = await loadFrameDetail(frameId);
    if (requestId !== frameDetailRequestId || myMiningSeats.latestFrameId !== frameId) {
      return;
    }
    frameDetail.value = detail;
  } catch (error) {
    if (hasFallbackDetail) return;
    console.error(`[Mining Dashboard] Failed to refresh live frame detail for frame ${frameId}`, error);
  }
}

Vue.onMounted(() => {
  void myMiningSeats.subscribeToDashboard({ selectLatestFrame: true });
  void myMiningSeats.subscribeToActivity();
  loadChartData();

  void blockWatch
    .start()
    .then(() => {
      lastBlockMinerAddress.value = blockWatch.bestBlockHeader.author;
      stopBestBlockSubscription = blockWatch.events.on('best-blocks', blocks => {
        lastBlockMinerAddress.value = blocks.at(-1)?.author;
      });
    })
    .catch(error => {
      console.error('[Mining Dashboard] Failed to subscribe to best blocks', error);
    });

  window.addEventListener('focus', onWindowFocus);
  document.addEventListener('visibilitychange', onVisibilityChange);
});

Vue.onUnmounted(() => {
  basics.miningAuction = undefined;
  myMiningSeats.unsubscribeFromDashboard();
  myMiningSeats.unsubscribeFromActivity();
  stopBestBlockSubscription?.();
  window.removeEventListener('focus', onWindowFocus);
  document.removeEventListener('visibilitychange', onVisibilityChange);
});
</script>

<style scoped>
@reference "../../main.css";

[box] {
  @apply min-w-0 rounded border-[1px] border-slate-400/30 bg-white py-2 shadow;
}

.seats-available {
  /* Span one summary card and its two surrounding gaps to align with the adjacent card edges. */
  width: calc((100% - var(--spacing) * 4 + 2px) / 5 + var(--spacing) * 4);
}

[stat-box] {
  @apply text-argon-600 relative flex flex-col items-center justify-center;
  &:hover::before {
    @apply bg-argon-200/10 absolute top-2 right-2 bottom-2 left-2 rounded;
    content: '';
  }
  span {
    @apply font-mono text-3xl font-bold;
  }
  label {
    @apply group-hover:text-argon-600/60 mt-1 text-sm text-gray-500;
  }
}
[spinner] {
  @apply h-6 min-h-6 w-6 min-w-6;
  &.active {
    border-radius: 50%;
    border: 10px solid;
    border-color: rgba(166, 0, 212, 0.15) rgba(166, 0, 212, 0.25) rgba(166, 0, 212, 0.35) rgba(166, 0, 212, 0.5);
    animation: rotation 1s linear infinite;
  }
}
</style>
