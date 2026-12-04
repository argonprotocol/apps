<template>
  <OverlayBase :isOpen="true" title="Stabilizer Buy Details" class="w-200" @close="emit('close')">
    <template #default="{ floatingZIndex }">
      <div class="px-10 py-5 text-base">
        <PopoverRoot v-if="purchases.length">
          <div class="group relative flex w-fit items-baseline gap-x-2">
            <h1 class="text-2xl font-bold text-slate-700 group-hover:text-slate-600">
              {{ numeral(formatUnits(principal, 6)).format('0,0.[00]') }} ARGN purchased
            </h1>
            <PopoverAnchor as-child>
              <ChevronDownIcon class="size-5 self-center text-slate-400 group-hover:text-slate-600" />
            </PopoverAnchor>
            <PopoverTrigger as-child>
              <button type="button" class="absolute inset-0 cursor-pointer" title="Show purchase details" />
            </PopoverTrigger>
          </div>
          <PopoverPortal>
            <PopoverContent
              side="bottom"
              align="start"
              :sideOffset="8"
              :collisionPadding="24"
              :style="{ zIndex: floatingZIndex }"
              class="w-110 rounded-md border border-gray-800/20 bg-white px-5 py-4 text-sm text-slate-600 shadow-xl"
            >
              <h2 class="border-b border-slate-200 pb-2 font-bold text-slate-700">Purchases on Ethereum</h2>
              <article
                v-for="purchase in purchases"
                :key="purchase.id"
                class="flex items-start justify-between gap-5 border-b border-slate-200 py-3 last:border-0"
              >
                <div>
                  <strong class="text-slate-700">
                    {{ numeral(formatUnits(purchase.principal ?? 0n, 6)).format('0,0.[00]') }} ARGN
                  </strong>
                  <div v-if="purchase.purchasedAt" class="mt-1 text-slate-500">
                    {{ dayjs(purchase.purchasedAt).format('M/D/YYYY [at] h:mm a') }}
                  </div>
                  <div v-if="StabilizerBuys.getRequestedLiquidId(purchase) !== undefined" class="mt-1 text-slate-500">
                    <template v-if="purchase.liquidRepaymentEvent">
                      {{ numeral(formatUnits(purchase.liquidRepaymentEvent.microgonsBurned, 6)).format('0,0.[00]') }}
                      ARGN paid down
                      <template v-if="purchase.releasedPrincipal">
                        · {{ numeral(formatUnits(purchase.releasedPrincipal, 6)).format('0,0.[00]') }} ARGN returned
                      </template>
                    </template>
                    <template v-else-if="purchase.repayLiquidId !== undefined">Liquid paydown</template>
                    <template v-else>Liquid paydown not applied</template>
                  </div>
                </div>
                <span
                  v-if="purchase.ethereumGatewayActivity || purchase.argonPurchaseEvent"
                  class="text-right whitespace-nowrap"
                >
                  {{
                    numeral(
                      formatUnits(
                        purchase.ethereumGatewayActivity?.purchase.usdcSpent ??
                          purchase.argonPurchaseEvent!.purchase.usdcSpent,
                        6,
                      ),
                    ).format('0,0.00')
                  }}
                  USDC
                </span>
              </article>
              <PopoverArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
            </PopoverContent>
          </PopoverPortal>
        </PopoverRoot>
        <p class="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-slate-500">
          <span v-if="purchasedAt">Purchased {{ dayjs(purchasedAt).format('M/D/YYYY') }}</span>
          <template v-if="releasedAt">
            <span v-if="purchasedAt" aria-hidden="true">·</span>
            <span>Funds available in your Internal App Wallet on {{ dayjs(releasedAt).format('M/D/YYYY') }}</span>
          </template>
          <template v-else-if="market.dates.releases[admissionFrame]">
            <span v-if="purchasedAt" aria-hidden="true">·</span>
            <span>
              Funds available in your Internal App Wallet on
              {{ dayjs(market.dates.releases[admissionFrame]).format('M/D/YYYY') }}
            </span>
          </template>
        </p>

        <details
          v-for="{ buy, liquid, estimate, returnedSatoshis } in paydowns"
          :key="buy.id"
          :open="!isBiddingOpen"
          class="group border-argon-600/30 bg-argon-600/5 mt-5 rounded-md border px-5 py-4"
        >
          <summary class="flex cursor-pointer list-none items-center justify-between gap-4">
            <h2 class="font-semibold text-slate-700">Liquid Paydown</h2>
            <span class="flex items-center gap-3">
              <button
                v-if="liquid"
                type="button"
                class="text-argon-600 inline-flex cursor-pointer items-center gap-2 hover:underline"
                @click.prevent.stop="emit('liquid', liquid)"
              >
                {{ satToBtcNm(liquid.isClosed ? liquid.originalSatoshis : liquid.satoshis).format('0,0.[00000000]') }}
                BTC Liquid
                <ChevronRightIcon class="size-4" />
              </button>
              <ChevronDownIcon class="size-4 shrink-0 text-slate-400 transition-transform group-open:rotate-180" />
            </span>
          </summary>
          <p class="mt-2 text-sm leading-6 text-slate-600">
            <template v-if="buy.liquidRepaymentEvent">
              <strong>
                ₳{{ numeral(formatUnits(buy.liquidRepaymentEvent.microgonsBurned, 6)).format('0,0.[00]') }}
              </strong>
              of your purchase paid down this Liquid.
              <template v-if="buy.releasedPrincipal || (returnedSatoshis ?? 0n) > 0n">
                <template v-if="buy.releasedPrincipal">
                  <strong>₳{{ numeral(formatUnits(buy.releasedPrincipal, 6)).format('0,0.[00]') }}</strong>
                  unused
                </template>
                <template v-if="returnedSatoshis !== undefined && returnedSatoshis > 0n">
                  <template v-if="buy.releasedPrincipal">{{ 'and ' }}</template>
                  <strong>{{ satToBtcNm(returnedSatoshis).format('0,0.[00000000]') }} BTC</strong>
                </template>
                returned to your Internal App Wallet.
              </template>
            </template>
            <template v-else-if="buy.argonPurchaseEvent && buy.repayLiquidId === undefined">
              Liquid Paydown could not be applied. Your purchase continues as an ordinary Stabilizer Buy.
            </template>
            <template v-else-if="estimate?.paydownPercent !== undefined">
              Currently applying
              <strong>₳{{ numeral(formatUnits(estimate.burnedMicrogons, 6)).format('0,0.[00]') }}</strong>
              to pay down
              <strong>
                {{ numeral(estimate.paydownPercent).formatIfElse(estimate.paydownPercent < 10, '0.[0]', '0') }}%
              </strong>
              of your Liquid, with
              <strong>₳{{ numeral(formatUnits(estimate.returnedMicrogons, 6)).format('0,0.[00]') }}</strong>
              returning to your Internal App Wallet.
              <template v-if="estimate.returnedAtTarget > estimate.returnedMicrogons">
                If ARGN returns to target, you keep
                <strong>₳{{ numeral(formatUnits(estimate.returnedAtTarget, 6)).format('0,0.[00]') }}</strong>
                of this purchase in your wallet.
              </template>
            </template>
            <template v-else>Current paydown estimate unavailable.</template>
            <span
              v-if="buy.repayLiquidId !== undefined && !buy.liquidRepaymentEvent"
              class="whitespace-nowrap text-slate-500"
            >
              ·
              <template v-if="confirmationDays !== undefined && confirmationDays > 0">
                {{ confirmationDays }} {{ confirmationDays === 1 ? 'day' : 'days' }} until confirmation
              </template>
              <template v-else>Awaiting confirmation</template>
            </span>
          </p>
        </details>

        <section
          v-if="!isBiddingOpen && returns && returns.availability !== 'unavailable'"
          class="border-argon-600/30 mt-5 rounded-md border py-5"
        >
          <div class="grid grid-cols-3 divide-x divide-slate-600/20 text-center">
            <div class="px-3">
              <header class="text-sm font-bold text-slate-400">TOTAL INVESTED</header>
              <div class="py-1 text-2xl font-bold text-slate-600">
                <template v-if="returns">
                  {{ microgonToMoneyNm(returns.investedCost).formatCurrency(currency.symbol) }}
                </template>
              </div>
              <div class="text-sm text-slate-500">Including fees</div>
            </div>
            <div class="px-3">
              <header class="text-sm font-bold text-slate-400">
                <template v-if="isBiddingUpcoming && !paydowns.length">PURCHASE SAVINGS</template>
                <template v-else>NET EARNINGS</template>
              </header>
              <div class="py-1 text-2xl font-bold text-slate-600">
                <template v-if="returns?.returnAmount !== undefined">
                  {{ microgonToMoneyNm(returns.returnAmount).formatCurrency(currency.symbol) }}
                  <template
                    v-if="
                      returns.maximumReturnAmount !== undefined && returns.maximumReturnAmount > returns.returnAmount
                    "
                  >
                    – {{ microgonToMoneyNm(returns.maximumReturnAmount).formatCurrency(currency.symbol) }}
                  </template>
                </template>
              </div>
              <div class="flex items-center justify-center gap-1 text-sm text-slate-500">
                <template v-if="isBiddingUpcoming && !paydowns.length">After fees · Bonus pending</template>
                <template v-else-if="returns.isEstimated">Estimate after fees</template>
                <template v-else>After fees</template>
                <Tooltip v-if="paydowns.length && returns.returnAmount !== undefined" :asChild="true" side="bottom">
                  <button type="button" aria-label="Net earnings information" class="inline-flex cursor-help">
                    <InformationCircleIcon class="size-4 text-gray-400" />
                  </button>
                  <template #content>
                    <dl class="grid grid-cols-[1fr_auto] gap-x-5 gap-y-1 text-sm font-normal text-slate-500">
                      <dt>Purchase savings after fees</dt>
                      <dd class="text-right font-semibold whitespace-nowrap">
                        {{ microgonToMoneyNm(principal - returns.investedCost).formatCurrency(currency.symbol) }}
                      </dd>
                      <template v-if="(rewards?.awardedReward ?? expectedBonus ?? 0n) > 0n">
                        <dt>Bid Bonus</dt>
                        <dd class="text-right font-semibold whitespace-nowrap">
                          {{ currency.symbol
                          }}{{ microgonToMoneyNm(rewards?.awardedReward ?? expectedBonus ?? 0n).format('0,0.[00]') }}
                        </dd>
                      </template>
                      <template v-if="paydownBonus > 0n || returns.potentialLiquidBonus > 0n">
                        <dt>Liquid Paydown Bonus</dt>
                        <dd class="text-right font-semibold whitespace-nowrap">
                          <template v-if="returns.potentialLiquidBonus > 0n">
                            Up to {{ currency.symbol
                            }}{{ microgonToMoneyNm(paydownBonus + returns.potentialLiquidBonus).format('0,0.[00]') }}
                          </template>
                          <template v-else>
                            {{ currency.symbol }}{{ microgonToMoneyNm(paydownBonus).format('0,0.[00]') }}
                          </template>
                        </dd>
                      </template>
                    </dl>
                  </template>
                </Tooltip>
              </div>
            </div>
            <div class="px-3">
              <header class="text-sm font-bold text-slate-400">
                <template v-if="isBiddingUpcoming && !paydowns.length">SAVINGS</template>
                {{ config.returnMetric }}
              </header>
              <div class="py-1 text-2xl font-bold text-slate-600">
                <Returns :returns="returns" :hideDecimalsAt="10" :showLabel="false" />
                <template
                  v-if="
                    config.returnMetric === 'APY' &&
                    returns.maximumApy !== undefined &&
                    returns.apy !== undefined &&
                    returns.maximumApy > returns.apy
                  "
                >
                  –
                  <Returns
                    :returns="{ apy: returns.maximumApy }"
                    metric="APY"
                    :showLabel="false"
                    :hideDecimalsAt="10"
                  />
                </template>
              </div>
              <div class="text-sm text-slate-500">
                <template v-if="config.returnMetric === 'RTD'">Since purchase</template>
                <template v-else>Annualized return</template>
              </div>
            </div>
          </div>
        </section>

        <details :open="market.data.currentFrameId < admissionFrame + 2" class="group mt-6 border-t border-slate-200">
          <summary class="flex cursor-pointer list-none items-center justify-between gap-3 py-4">
            <h2 class="font-bold text-slate-700">
              <template v-if="market.data.currentFrameId < admissionFrame + 2">Bidding for a Bonus</template>
              <template v-else>Bonuses</template>
            </h2>
            <span class="flex items-center gap-3 text-sm text-slate-500">
              <span v-if="!isBiddingOpen && totalBonus !== undefined" class="flex items-center gap-3 group-open:hidden">
                <span>
                  {{ currency.symbol }}{{ microgonToMoneyNm(totalBonus).format('0,0.[00]') }}
                  <template v-if="maximumBonus !== undefined && maximumBonus > totalBonus">
                    – {{ currency.symbol }}{{ microgonToMoneyNm(maximumBonus).format('0,0.[00]') }}
                  </template>
                  total bonus
                </span>
                <span v-if="rewards?.awardedReward === undefined || (returns?.potentialLiquidBonus ?? 0n) > 0n">
                  · Estimated
                </span>
                <span v-else-if="totalBonus > 0n && !rewards.payout">· Payment pending</span>
                <span v-else>· Earned</span>
              </span>
              <span v-else-if="market.data.currentFrameId >= admissionFrame + 2" class="group-open:hidden">
                Result pending
              </span>
              <ChevronDownIcon class="size-4 shrink-0 text-slate-400 transition-transform group-open:rotate-180" />
            </span>
          </summary>
          <p class="text-sm leading-relaxed text-slate-500">
            The Argon network offers bonuses for Stabilizer Buys.
            <template v-if="isBiddingOpen && bidOptions.matchingBasis !== undefined">
              <!-- prettier-ignore -->
              <template v-if="bidOptions.rewardBudget !== undefined && bidOptions.rewardBudget < bidOptions.matchingBasis">
                Your maximum bonus is {{ currency.symbol }}{{ microgonToMoneyNm(bidOptions.matchingBasis).format('0,0.[00]') }},
                but this round’s smaller pool caps it at {{ currency.symbol }}{{ microgonToMoneyNm(bidOptions.rewardBudget).format('0,0.[00]') }}.
              </template>
              <template v-else>
                Your maximum bonus is {{ currency.symbol
                }}{{ microgonToMoneyNm(bidOptions.matchingBasis).format('0,0.[00]') }}, subject to this round’s
                available funding.
              </template>
            </template>
            <template v-if="isBiddingUpcoming || (bidOptions.cohortBids?.length ?? 0) > 1">
              <!-- prettier-ignore -->
              <template v-if="rewards?.awardedReward !== undefined || market.data.currentFrameId >= admissionFrame + 2">
                Buyers who accepted less of their maximum bonus were considered first.
              </template>
              <template v-else>You can move ahead of other buyers by accepting less of your maximum bonus.</template>
            </template>
            <a
              :href="`${NetworkConfig.websiteHost}/docs/network-rules/market-stabilizers#stabilizer-buys`"
              target="_blank"
            >
              Learn more.
            </a>
          </p>
          <div class="mt-5 grid grid-cols-2 items-stretch divide-x divide-slate-400/30">
            <div class="text-center">
              <template v-if="totalBonus !== undefined">
                <header class="font-bold text-gray-600/60">TOTAL BONUS</header>
                <div class="text-argon-600 py-1 text-3xl font-bold">
                  {{ currency.symbol }}{{ microgonToMoneyNm(totalBonus).format('0,0.[00]') }}
                  <template v-if="maximumBonus !== undefined && maximumBonus > totalBonus">
                    – {{ currency.symbol }}{{ microgonToMoneyNm(maximumBonus).format('0,0.[00]') }}
                  </template>
                </div>
                <div class="flex items-center justify-center gap-1 font-light text-slate-500">
                  <template v-if="rewards?.awardedReward === undefined || (returns?.potentialLiquidBonus ?? 0n) > 0n">
                    Estimated
                  </template>
                  <template v-else>Earned</template>
                  <Tooltip v-if="paydowns.length" :asChild="true" side="bottom">
                    <button type="button" aria-label="Bonus breakdown" class="inline-flex cursor-help">
                      <InformationCircleIcon class="size-4 text-gray-400" />
                    </button>
                    <template #content>
                      <dl class="grid grid-cols-[1fr_auto] gap-x-5 gap-y-1 text-sm font-normal text-slate-500">
                        <dt>Bid Bonus</dt>
                        <dd class="text-right">
                          {{ currency.symbol }}{{ microgonToMoneyNm(bidBonus ?? 0n).format('0,0.[00]') }}
                        </dd>
                        <dt>Liquid Paydown Bonus</dt>
                        <dd class="text-right">
                          <template v-if="(returns?.potentialLiquidBonus ?? 0n) > 0n">
                            Up to {{ currency.symbol
                            }}{{
                              microgonToMoneyNm(paydownBonus + (returns?.potentialLiquidBonus ?? 0n)).format('0,0.[00]')
                            }}
                          </template>
                          <template v-else>
                            {{ currency.symbol }}{{ microgonToMoneyNm(paydownBonus).format('0,0.[00]') }}
                          </template>
                        </dd>
                      </dl>
                    </template>
                  </Tooltip>
                </div>
              </template>
              <template v-else>
                <header class="font-bold text-gray-600/60">BONUS POOL</header>
                <div v-if="bidOptions.rewardBudget !== undefined" class="text-argon-600 py-1 text-3xl font-bold">
                  {{ currency.symbol }}{{ microgonToMoneyNm(bidOptions.rewardBudget).format('0,0.[00]') }}
                </div>
                <div v-else class="py-1 text-3xl font-bold text-slate-500">
                  <template v-if="market.data.currentFrameId < admissionFrame + 2">Pending</template>
                  <template v-else>Unavailable</template>
                </div>
                <div class="font-light text-slate-500">For This Bidding Round</div>
              </template>
            </div>
            <CountdownClock
              v-if="biddingCountdownAt"
              :time="dayjs.utc(biddingCountdownAt)"
              v-slot="{ days, hours, minutes, seconds, isFinished }"
            >
              <div class="flex items-start justify-center gap-5">
                <svg
                  v-if="isBiddingOpen && market.dates.opens[admissionFrame] && !isFinished"
                  viewBox="0 0 36 36"
                  class="size-16 shrink-0 -rotate-90 self-center"
                  aria-hidden="true"
                >
                  <circle cx="18" cy="18" r="16" fill="none" class="stroke-current text-gray-200" stroke-width="3" />
                  <circle
                    cx="18"
                    cy="18"
                    r="16"
                    fill="none"
                    class="text-argon-600 stroke-current"
                    stroke-width="3"
                    stroke-dasharray="100"
                    :stroke-dashoffset="
                      ((days * 86400 + hours * 3600 + minutes * 60 + seconds) * 100_000) /
                      (market.dates.closes[admissionFrame].getTime() - market.dates.opens[admissionFrame].getTime())
                    "
                  />
                </svg>
                <div class="text-center">
                  <header class="font-bold text-gray-600/60">
                    <template v-if="isBiddingUpcoming">BONUS BIDDING STARTS</template>
                    <template v-else-if="isFinished">BIDDING CLOSED</template>
                    <template v-else>BIDDING CLOSES IN</template>
                  </header>
                  <div v-if="!isFinished" class="text-argon-600 py-1 font-mono text-3xl font-bold tabular-nums">
                    <span v-if="days">{{ days }}d</span>
                    {{ numeral(hours).format('00') }}:{{ numeral(minutes).format('00') }}:{{
                      numeral(seconds).format('00')
                    }}
                  </div>
                  <div v-if="!isFinished" class="font-light text-slate-500">
                    <template v-if="isBiddingUpcoming">Until You Can Bid</template>
                    <template v-else>To Submit Your Bid</template>
                  </div>
                  <div v-else-if="isBiddingUpcoming" class="mt-1 text-slate-500">Awaiting the next frame</div>
                  <template v-else>
                    <div class="text-argon-600 py-1 text-3xl font-bold">
                      {{ dayjs(market.dates.closes[admissionFrame]).format('M/D/YYYY') }}
                    </div>
                    <div class="font-light text-slate-500">
                      {{ dayjs(market.dates.closes[admissionFrame]).format('h:mm a') }}
                    </div>
                  </template>
                </div>
              </div>
            </CountdownClock>
          </div>

          <section class="mt-6">
            <table
              v-if="bidOptions.cohortBids?.length || rewards?.awardedReward !== undefined"
              aria-label="Bonus bids"
              class="w-full text-left"
            >
              <thead class="border-b border-slate-400/30 font-light text-slate-500">
                <tr>
                  <th scope="col" class="px-3 pb-3 font-normal">Buyer</th>
                  <th scope="col" class="px-3 pb-3 text-right font-normal">
                    <div class="flex items-center justify-end gap-1">
                      Bid
                      <Tooltip :asChild="true" side="top">
                        <button type="button" aria-label="How bonus bids work" class="inline-flex cursor-help">
                          <InformationCircleIcon class="size-4 text-gray-400" />
                        </button>
                        <template #content>
                          Your bid is the percentage of your maximum bonus you’ll accept. Lower percentages rank first;
                          ties favor larger maximum bonuses.
                        </template>
                      </Tooltip>
                    </div>
                  </th>
                  <th scope="col" class="px-3 pb-3 text-right font-normal">Requested</th>
                  <th scope="col" class="px-3 pb-3 text-right font-normal">
                    <template v-if="rewards?.awardedReward !== undefined">Earned</template>
                    <template v-else-if="!isBiddingOpen">Expected</template>
                    <template v-else>Estimated</template>
                  </th>
                </tr>
              </thead>
              <tbody>
                <template v-if="rewards?.awardedReward === undefined">
                  <template v-for="(bid, index) in bidOptions.cohortBids" :key="bid.ownerAccount">
                    <tr v-if="index === fundingCutoffIndex">
                      <td colspan="4" class="border-y border-dashed border-slate-400 py-2 text-center text-slate-500">
                        <div class="flex items-center justify-center gap-1">
                          Outside bonus cutoff
                          <Tooltip :asChild="true" side="top">
                            <button type="button" aria-label="Bonus cutoff" class="inline-flex cursor-help">
                              <InformationCircleIcon class="size-4 text-gray-400" />
                            </button>
                            <template #content>
                              Up to 90% of this round’s total maximum bonuses qualify. The last included buyer may
                              receive a partial bonus, even with funds left in the pool.
                            </template>
                          </Tooltip>
                        </div>
                      </td>
                    </tr>
                    <tr
                      class="border-b border-slate-400/20 text-slate-500"
                      :class="{
                        'bg-argon-600/10 text-argon-600 font-semibold': bid.ownerAccount === rewards?.ownerAccount,
                      }"
                    >
                      <td class="relative px-3 py-3">
                        <Tooltip
                          v-if="
                            isBiddingOpen && bid.ownerAccount === rewards?.ownerAccount && bidAheadPercent !== undefined
                          "
                          :asChild="true"
                          side="top"
                        >
                          <button
                            type="button"
                            aria-label="Move up"
                            :disabled="!bidOptions.canEdit || bidOptions.isSubmitting"
                            class="bg-argon-button hover:bg-argon-button-hover absolute top-1/2 -left-1 -translate-x-full -translate-y-1/2 cursor-pointer rounded-md p-2 text-white disabled:cursor-default disabled:opacity-40"
                            @click="rewardPercent = bidAheadPercent ?? rewardPercent"
                          >
                            <ArrowUpIcon class="size-4" />
                          </button>
                          <template #content>Move ahead of the next buyer, then submit your bid.</template>
                        </Tooltip>
                        <div class="flex items-center gap-3">
                          <span class="w-5 text-right font-light">
                            <template v-if="bid.latestBid > 0">{{ index + 1 }}</template>
                            <template v-else>–</template>
                          </span>
                          <span v-if="bid.ownerAccount === rewards?.ownerAccount">You</span>
                          <span v-else class="font-mono">
                            {{ bid.ownerAccount.slice(0, 6) }}…{{ bid.ownerAccount.slice(-4) }}
                          </span>
                        </div>
                      </td>
                      <td class="px-3 py-3 text-right">
                        <InputNumber
                          v-if="isBiddingOpen && bid.ownerAccount === rewards?.ownerAccount"
                          :modelValue="displayedRewardPercent"
                          :disabled="!bidOptions.canEdit || bidOptions.isSubmitting"
                          :min="0"
                          :max="100"
                          :dragBy="1"
                          :dragByMin="1"
                          :maxDecimals="0"
                          :hideArrows="true"
                          suffix="%"
                          aria-label="Bonus bid percentage"
                          class="reward-bid-input -mr-2 ml-auto w-24 py-1 pr-0 pl-1"
                          @update:modelValue="rewardPercent = $event"
                        />
                        <template v-else>{{ bid.latestBid }}%</template>
                      </td>
                      <td class="px-3 py-3 text-right">
                        {{ currency.symbol }}{{ microgonToMoneyNm(bid.requestedReward).format('0,0.[00]') }}
                      </td>
                      <td class="px-3 py-3 text-right">
                        {{ currency.symbol }}{{ microgonToMoneyNm(bid.fundingEstimate).format('0,0.[00]') }}
                        <span
                          v-if="bid.fundingEstimate > 0n && bid.fundingEstimate < bid.requestedReward"
                          class="font-light"
                        >
                          (partial)
                        </span>
                      </td>
                    </tr>
                  </template>
                </template>
                <tr v-else class="bg-argon-600/10 text-argon-600 border-b border-slate-400/20 font-semibold">
                  <td class="px-3 py-3">You</td>
                  <td class="px-3 py-3 text-right">{{ rewards.latestBid }}%</td>
                  <td class="px-3 py-3 text-right">
                    <template v-if="rewards.requestedReward !== undefined">
                      {{ currency.symbol }}{{ microgonToMoneyNm(rewards.requestedReward).format('0,0.[00]') }}
                    </template>
                  </td>
                  <td class="px-3 py-3 text-right">
                    {{ currency.symbol }}{{ microgonToMoneyNm(rewards.awardedReward).format('0,0.[00]') }}
                  </td>
                </tr>
              </tbody>
            </table>

            <p v-if="bidOptions.canEdit && rewardPercent === 0" class="mt-3 font-light text-slate-500">
              You’re opting out of bonuses.
            </p>
          </section>

          <p v-if="isBiddingOpen" class="mt-4 text-sm text-slate-500">
            <template v-if="bidAheadPercent !== undefined">
              Use the up arrow to move ahead, then submit your bid.
            </template>
            <template v-else>Choose your bonus percentage, then submit your bid.</template>
          </p>

          <p
            v-if="
              !paydowns.length &&
              isBiddingOpen &&
              bidOptions.estimatedApy !== undefined &&
              bidOptions.projectedEarnings !== undefined
            "
            class="mt-4 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-slate-500"
          >
            <span>Your estimate:</span>
            <span class="text-argon-600 font-semibold">
              {{ microgonToMoneyNm(bidOptions.projectedEarnings).formatCurrency(currency.symbol, 1) }}
            </span>
            net earnings
            <span aria-hidden="true">·</span>
            <span class="text-argon-600 font-semibold">
              <Returns :returns="{ apy: bidOptions.estimatedApy }" metric="APY" :hideDecimalsAt="10" />
            </span>
            <Tooltip :asChild="true" side="top">
              <button type="button" aria-label="Estimated earnings information" class="inline-flex cursor-help">
                <InformationCircleIcon class="size-4 text-gray-400" />
              </button>
              <template #content>
                Includes your purchase savings and estimated bonus, after fees. Your bonus can change until bidding
                closes.
              </template>
            </Tooltip>
          </p>
          <template v-if="rewards?.awardedReward !== undefined">
            <template v-if="rewards.payout">
              <p v-if="!releasedAt" class="mt-4 text-sm text-slate-500">
                Bonus paid to your Internal App Wallet on
                {{ dayjs(rewards.payout.blockTime).format('M/D/YYYY [at] h:mm a') }}.
              </p>
            </template>
            <template v-else-if="rewards.awardedReward > 0n">
              <p
                v-if="rewards.maturesAtFrame !== undefined && market.data.currentFrameId >= rewards.maturesAtFrame"
                class="mt-4 text-sm text-slate-500"
              >
                Your bonus payment is queued.
              </p>
              <p
                v-else-if="!position?.heldPrincipal && market.dates.releases[admissionFrame]"
                class="mt-4 text-sm text-slate-500"
              >
                Bonus available from {{ dayjs(market.dates.releases[admissionFrame]).format('M/D/YYYY') }}.
              </p>
            </template>
          </template>
          <p v-else-if="isBiddingUpcoming" class="mt-5 border-t border-slate-200 pt-4 text-sm text-slate-500">
            Bonus bidding starts
            <template v-if="market.dates.opens[admissionFrame]">
              {{ dayjs(market.dates.opens[admissionFrame]).format('M/D [at] h:mm a') }}
            </template>
            <template v-else>in the next frame</template>
            <template v-if="market.dates.closes[admissionFrame]">
              and closes {{ dayjs(market.dates.closes[admissionFrame]).format('M/D [at] h:mm a') }}
            </template>
            .
          </p>
          <p
            v-else-if="market.data.currentFrameId === admissionFrame + 1 && !isBiddingOpen"
            class="mt-4 text-sm text-slate-500"
          >
            Waiting for the bonus pool to be funded. You can submit your bid once funding is available.
          </p>
          <p v-else-if="expectedBonus !== undefined" class="mt-4 text-sm text-slate-500">
            Bidding is complete.
            <template v-if="expectedBonus > 0n">
              Your bonus is scheduled for payment
              <template v-if="market.dates.releases[admissionFrame]">
                on {{ dayjs(market.dates.releases[admissionFrame]).format('M/D/YYYY') }}.
              </template>
              <template v-else>at the end of your holding period.</template>
            </template>
            <template v-else>Your bid did not receive a bonus allocation.</template>
          </p>
          <p v-else-if="!isBiddingOpen" class="mt-4 text-sm text-slate-500">
            Bidding is complete. The closed bidding result is unavailable.
          </p>
        </details>

        <p
          v-if="bidOptions.error"
          role="alert"
          class="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-700"
        >
          {{ bidOptions.error }}
        </p>

        <div class="mt-3 flex justify-end gap-3 py-3">
          <button
            type="button"
            class="cursor-pointer rounded-md border border-slate-300 px-4 py-2 text-slate-600 hover:bg-slate-50"
            @click="emit('close')"
          >
            Close
          </button>
          <button
            v-if="isBiddingOpen"
            type="button"
            :disabled="
              !bidOptions.canSubmit ||
              bidOptions.isSubmitting ||
              (rewardPercent > 0 && rewardPercent === rewards?.latestBid)
            "
            class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-5 py-2 font-semibold text-white disabled:cursor-default disabled:opacity-40"
            @click="submitBid()"
          >
            <template v-if="bidOptions.isSubmitting">Submitting Bid…</template>
            <template v-else-if="displayedRewardPercent === 0">Opt Out of Bonuses</template>
            <template
              v-else-if="
                rewards &&
                market.data.market?.maxPositiveBids !== undefined &&
                rewards.bidCount >= market.data.market?.maxPositiveBids
              "
            >
              Bid Limit Reached
            </template>
            <template v-else>
              Submit Bid
              <template v-if="rewards && market.data.market?.maxPositiveBids !== undefined">
                #{{ rewards.bidCount + 1 }} of {{ market.data.market?.maxPositiveBids }}
              </template>
              &raquo;
            </template>
          </button>
        </div>
      </div>
    </template>
  </OverlayBase>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { formatUnits } from 'viem';
import { NetworkConfig, StabilizerBuy } from '@argonprotocol/apps-core';
import { StabilizerBuys } from '../lib/StabilizerBuys.ts';
import { ArrowUpIcon, ChevronDownIcon, ChevronRightIcon, InformationCircleIcon } from '@heroicons/vue/24/outline';
import dayjs from 'dayjs';
import { PopoverAnchor, PopoverArrow, PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import OverlayBase from './OverlayBase.vue';
import InputNumber from '../components/InputNumber.vue';
import Tooltip from '../components/Tooltip.vue';
import CountdownClock from '../components/CountdownClock.vue';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import { getCurrency } from '../stores/currency.ts';
import { getConfig } from '../stores/config.ts';
import Returns from '../components/Returns.vue';

import { useMarketStabilizers } from '../stores/marketStabilizers.ts';
import { getStabilizerBuys, getStabilizerBuyOperations } from '../stores/stabilizerBuys.ts';
import { getWalletKeys, useWallets } from '../stores/wallets.ts';
import { getTransactionFailureMessage } from '../lib/TransactionInfo.ts';
import { projectStabilizerBuyBid } from '../lib/financials/StabilizerBuys.ts';
import type { BitcoinLiquid } from '../lib/BitcoinLiquid.ts';

const props = withDefaults(defineProps<{ admissionFrame: number; liquids?: readonly BitcoinLiquid[] }>(), {
  liquids: () => [],
});
const emit = defineEmits<{ close: []; liquid: [liquid: BitcoinLiquid] }>();

const market = useMarketStabilizers();
const buys = getStabilizerBuys();
const walletKeys = getWalletKeys();
const wallets = useWallets();
const currency = getCurrency();
const config = getConfig();
const { microgonToMoneyNm, satToBtcNm } = createNumeralHelpers(currency);

const purchases = computed(() => market.data.buys.filter(buy => buy.admissionFrame === props.admissionFrame));
const paydowns = computed(() =>
  market.liquidPaydowns.filter(paydown => paydown.buy.admissionFrame === props.admissionFrame),
);
const confirmationDays = computed(() => {
  const holdFrames = market.data.market?.purchaseHoldFrames;
  if (holdFrames === undefined) return;
  return Math.max(0, props.admissionFrame + holdFrames - market.data.currentFrameId);
});
const principal = computed(() => purchases.value.reduce((sum, buy) => sum + (buy.principal ?? 0n), 0n));
const returns = computed(() => market.returns.byFrame[props.admissionFrame]);
const expectedBonus = computed(() => market.closedAuctionBids.get(props.admissionFrame)?.fundingEstimate);
const purchasedAt = computed(() => {
  const dates = purchases.value.flatMap(buy => (buy.purchasedAt ? [buy.purchasedAt.getTime()] : []));

  if (dates.length) return new Date(Math.min(...dates));
});
const releasedAt = computed(() => {
  if (!purchases.value.length || purchases.value.some(buy => !buy.purchaseArgonReleaseBlockTime)) return;

  return new Date(Math.max(...purchases.value.map(buy => buy.purchaseArgonReleaseBlockTime!.getTime())));
});

const rewards = computed(() =>
  market.data.frameRewards.find(rewards => rewards.admissionFrame === props.admissionFrame),
);
const paydownBonus = computed(
  () => rewards.value?.repaymentRewards?.reduce((sum, reward) => sum + reward.amount, 0n) ?? 0n,
);
const bidBonus = computed(() => rewards.value?.awardedReward ?? expectedBonus.value);
const totalBonus = computed(() => {
  if (bidBonus.value === undefined) return;
  return bidBonus.value + paydownBonus.value;
});
const maximumBonus = computed(() => {
  if (totalBonus.value === undefined) return;
  return totalBonus.value + (returns.value?.potentialLiquidBonus ?? 0n);
});
const position = computed(() =>
  market.data.positions.find(position => position.admissionFrame === props.admissionFrame),
);
const isBiddingOpen = computed(
  () => rewards.value?.awardedReward === undefined && !!position.value?.isBiddingOpen(market.data.currentFrameId),
);
const isBiddingUpcoming = computed(() => market.data.currentFrameId <= props.admissionFrame);
const biddingCountdownAt = computed(() => {
  if (isBiddingUpcoming.value) return market.dates.opens[props.admissionFrame];
  return market.dates.closes[props.admissionFrame];
});

const investmentPeriodDays = computed(() => market.data.market?.purchaseHoldFrames);

const rewardPercent = ref(rewards.value?.latestBid ?? 0);
const isBidding = ref(false);
const bidError = ref<string>();
const bidFee = ref<bigint>();

watch(
  [
    () => props.admissionFrame,
    rewardPercent,
    () => market.data.currentFrameId,
    () => wallets.defaultArgonWallet.availableMicrogons,
    () => walletKeys.canSign,
    () => position.value?.purchase.principal,
    () => position.value?.purchase.positiveBidCount,
    () => position.value?.purchase.bidRate.toFixed(),
  ],
  async ([admissionFrame, rewardPercent], _, onCleanup) => {
    bidFee.value = undefined;
    bidError.value = undefined;

    let active = true;
    onCleanup(() => {
      active = false;
    });

    if (admissionFrame === undefined || !position.value || !market.data.market) return;

    const error = position.value.getBidError({
      currentFrameId: market.data.currentFrameId,
      rewardPercent,
      maxPositiveBids: market.data.market.maxPositiveBids,
    });
    if (error) return;
    try {
      const txSigner = await walletKeys.getDefaultArgonSigner();
      if (!active) return;
      const prepared = await getStabilizerBuyOperations().stabilizerBuyBid.prepare({
        admissionFrame,
        rewardPercent,
        txSigner,
      });
      if (active) {
        bidFee.value = prepared.txFeePlusTip;
        if (!prepared.canAfford) bidError.value = 'Add ARGN to pay the bonus bid transaction fee.';
      }
    } catch (error) {
      if (active) bidError.value = (error as Error).message;
    }
  },
  { immediate: true },
);

const bidOptions = computed(() => {
  const admissionFrame = props.admissionFrame;
  if (admissionFrame === undefined) return { canSubmit: false };

  const snapshot = market.data.auctionsByFrame[admissionFrame];
  const inclusionPercent = market.data.market?.auctionInclusionPercent;
  if (!snapshot || snapshot.auction.budget === null || !inclusionPercent) return { canSubmit: false };

  const own = position.value;
  const hasPendingBid = !!getStabilizerBuyOperations().stabilizerBuyBid.getPendingForFrame(admissionFrame);
  const canEdit =
    walletKeys.canSign && !!own?.isBiddingOpen(market.data.currentFrameId) && !isBidding.value && !hasPendingBid;

  let bids = snapshot.bids;
  if (own) {
    bids = bids.filter(bid => bid.ownerAccount !== buys.accountAddress);
    bids.push({
      ownerAccount: buys.accountAddress,
      latestBid: canEdit ? rewardPercent.value : own.purchase.bidRate.times(100).toNumber(),
      matchingBasis: own.matchingBasis,
    });
  }

  const cohortBids = StabilizerBuy.allocateBids(bids, snapshot.auction, inclusionPercent);
  const ownBid = cohortBids.find(bid => bid.ownerAccount === buys.accountAddress);

  let projection;
  if (ownBid && bidFee.value !== undefined && investmentPeriodDays.value) {
    projection = projectStabilizerBuyBid({
      snapshot: buys.snapshot,
      admissionFrame,
      reward: ownBid.fundingEstimate,
      bidFee: bidFee.value,
      periodDays: investmentPeriodDays.value,
    });
  }

  const error = own?.getBidError({
    currentFrameId: market.data.currentFrameId,
    rewardPercent: rewardPercent.value,
    maxPositiveBids: market.data.market?.maxPositiveBids ?? 0,
  });

  return {
    estimatedApy: projection?.apy,
    projectedEarnings: projection?.earnings,
    cohortBids,
    rewardBudget: snapshot.auction.budget ?? undefined,
    matchingBasis: ownBid?.matchingBasis,
    maxPositiveBids: market.data.market?.maxPositiveBids,
    canEdit,
    canSubmit: canEdit && !error && !bidError.value && bidFee.value !== undefined,
    isSubmitting: isBidding.value || hasPendingBid,
    error: bidError.value,
  };
});

async function submitBid() {
  if (isBidding.value) return;

  // Busy rendering can update the input while the signer is being acquired.
  const bid = { admissionFrame: props.admissionFrame, rewardPercent: rewardPercent.value };
  isBidding.value = true;
  bidError.value = undefined;
  try {
    const txSigner = await walletKeys.getDefaultArgonSigner();
    const info = await getStabilizerBuyOperations().stabilizerBuyBid.submit({
      ...bid,
      txSigner,
    });
    await info.waitForPostProcessing;
    const failure = getTransactionFailureMessage(info);
    if (failure) throw new Error(failure);
  } catch (error) {
    bidError.value = (error as Error).message;
  } finally {
    isBidding.value = false;
  }
}

const displayedRewardPercent = computed(() =>
  bidOptions.value.canEdit ? rewardPercent.value : (rewards.value?.latestBid ?? rewardPercent.value),
);
const fundingCutoffIndex = computed(() =>
  bidOptions.value.cohortBids?.findIndex(bid => bid.latestBid > 0 && bid.fundingEstimate === 0n),
);
const bidAheadPercent = computed(() =>
  StabilizerBuy.getBidAheadPercent(bidOptions.value.cohortBids ?? [], buys.accountAddress),
);
</script>
<style scoped>
.reward-bid-input {
  font: inherit;
}

.reward-bid-input :deep([InputFieldWrapper]) {
  justify-content: flex-end;
}

.reward-bid-input :deep([Suffix]) {
  min-width: 0;
  flex-grow: 0;
  opacity: 1;
}
</style>
