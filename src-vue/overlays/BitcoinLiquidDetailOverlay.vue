<template>
  <OverlayBase
    :isOpen="true"
    title="Bitcoin Liquid Details"
    class="min-h-60 w-240 text-sm"
    @close="closeOverlay"
    @pressEsc="closeOverlay"
  >
    <template #actions="{ floatingZIndex }">
      <PopoverRoot v-if="!isClosed" v-model:open="closePopoverOpen">
        <PopoverAnchor as-child>
          <span
            NotDraggable
            class="inline-flex items-center gap-2 text-sm"
            @click.stop
            @pointerdown.stop
            @mousedown.stop
          >
            <DropdownMenuRoot :modal="false">
              <DropdownMenuTrigger
                ref="actionsMenuTrigger"
                data-testid="BitcoinLiquidDetailOverlay.openActionsMenu"
                aria-label="Liquid options"
                :title="actionUnavailableReason || undefined"
                :aria-busy="closeTransaction.status === 'pending' || ratchetTransaction.status === 'pending'"
                class="z-10 flex h-[34px] w-[34px] cursor-pointer items-center justify-center rounded-md border border-slate-400/60 text-sm/6 font-semibold text-[#B74CBA] hover:border-slate-500/60 hover:bg-[#f1f3f7] focus:outline-none"
              >
                <MoreIcon class="h-5 w-5" aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuPortal>
                <DropdownMenuContent
                  align="end"
                  :alignOffset="-8"
                  :sideOffset="4"
                  :collisionPadding="24"
                  :style="{ zIndex: floatingZIndex }"
                  class="bg-argon-menu-bg flex min-w-48 flex-col rounded p-1 text-sm/6 text-gray-900 shadow-lg ring-1 ring-gray-900/20"
                  @closeAutoFocus="
                    (closePopoverOpen || ratchetPopoverOpen || lockedBitcoinPopoverOpen) && $event.preventDefault()
                  "
                >
                  <DropdownMenuItem
                    data-testid="BitcoinLiquidDetailOverlay.extendLock"
                    :disabled="!lockedBitcoinRows.length || !!actionUnavailableReason"
                    class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none data-[disabled]:pointer-events-none data-[disabled]:text-gray-400"
                    @select="lockedBitcoinPopoverOpen = true"
                  >
                    {{ lockedBitcoinRows.length === 1 ? 'Manage Bitcoin Lock' : 'Manage Bitcoin Locks' }}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator class="my-1 h-px bg-slate-400/30" />
                  <DropdownMenuItem
                    data-testid="BitcoinLiquidDetailOverlay.openRatchetMenuReview"
                    :disabled="
                      !!actionUnavailableReason ||
                      ((!isRatchetAvailable || !ratchetPreview) && ratchetTransaction.status !== 'pending')
                    "
                    class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none data-[disabled]:pointer-events-none data-[disabled]:text-gray-400"
                    @select="ratchetPopoverOpen = true"
                  >
                    <template v-if="ratchetTransaction.status === 'pending'">Ratcheting Liquid</template>
                    <template v-else>Ratchet</template>
                    <ArrowPathIcon
                      v-if="ratchetTransaction.status === 'pending'"
                      class="size-4 shrink-0 animate-spin"
                      aria-hidden="true"
                    />
                  </DropdownMenuItem>
                  <DropdownMenuSeparator class="my-1 h-px bg-slate-400/30" />
                  <DropdownMenuItem
                    data-testid="BitcoinLiquidDetailOverlay.openCloseReview"
                    :disabled="!!actionUnavailableReason && closeTransaction.status !== 'pending'"
                    class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none data-[disabled]:pointer-events-none data-[disabled]:text-gray-400"
                    @select="closePopoverOpen = true"
                  >
                    <template v-if="closeTransaction.status === 'pending'">Repaying Liquid</template>
                    <template v-else>Repay to Release</template>
                    <ArrowPathIcon
                      v-if="closeTransaction.status === 'pending'"
                      class="size-4 shrink-0 animate-spin"
                      aria-hidden="true"
                    />
                  </DropdownMenuItem>
                  <DropdownMenuArrow :width="22" :height="12" class="fill-argon-menu-bg stroke-gray-300" />
                </DropdownMenuContent>
              </DropdownMenuPortal>
            </DropdownMenuRoot>
          </span>
        </PopoverAnchor>
        <PopoverPortal>
          <PopoverContent
            aria-label="Liquid repayment"
            @closeAutoFocus.prevent="actionsMenuTrigger?.$el.focus()"
            side="bottom"
            align="end"
            :alignOffset="-8"
            :sideOffset="4"
            :collisionPadding="24"
            :style="{ zIndex: floatingZIndex }"
            class="w-110 rounded-md border border-gray-800/20 bg-white px-5 py-4 text-sm text-slate-600 shadow-xl"
          >
            <template v-if="closeTransaction.status === 'pending'">
              <h2 class="font-bold text-slate-700">Repaying Liquid</h2>
              <TransactionProgress
                :progress="closeTransaction.progressPct"
                :label="closeTransaction.progressLabel"
                class="mt-3"
              />
              <p class="mt-3 text-slate-400">You can close this window without stopping the transaction.</p>
            </template>
            <template v-else-if="closeTransaction.status === 'error'">
              <h2 class="font-bold text-slate-700">
                <template v-if="closeTransaction.retryAction === 'resume'">Repayment completed on-chain</template>
                <template v-else>Unable to release Bitcoin</template>
              </h2>
              <p class="mt-2 text-red-700">{{ closeTransaction.error }}</p>
              <button
                class="bg-argon-600 hover:bg-argon-700 mt-4 w-full cursor-pointer rounded-md px-5 py-2 font-semibold text-white"
                @click="retryClose"
              >
                {{ closeTransaction.retryAction === 'resume' ? 'Finish Releasing Bitcoin' : 'Try Again' }}
              </button>
            </template>
            <template v-else>
              <h2 class="font-bold text-slate-700">Review repayment</h2>
              <p class="mt-2">
                Repay
                <FormattedMoney :microgons="repaymentAmount" :fixedCurrency="UnitOfMeasurement.ARGN" />
                to release {{ satToBtcNm(repayableSatoshis).format('0,0.[00000000]') }} BTC to your Bitcoin wallet.
                <template v-if="repayableSatoshis === liquid.satoshis">This ends the Liquid.</template>
                <template v-else>
                  Bitcoin reserved for pending purchases stays locked until those purchases settle.
                </template>
              </p>
              <dl class="mt-3 grid grid-cols-[1fr_auto] gap-x-5 gap-y-1.5">
                <dt>Repayment amount</dt>
                <dd v-if="closeQuote" class="text-right font-mono tabular-nums">
                  <FormattedMoney
                    :microgons="closeQuote.requiredWalletBalanceMicrogons - closeQuote.feeMicrogons"
                    :fixedCurrency="UnitOfMeasurement.ARGN"
                  />
                </dd>
                <dd v-else-if="closeQuoteState.status === 'loading'" class="text-right">Calculating...</dd>
                <dd v-else class="text-right">Unavailable</dd>
                <dt>Estimated fees</dt>
                <dd v-if="closeQuote" class="text-right font-mono tabular-nums">
                  <FormattedMoney :microgons="closeQuote.feeMicrogons" :fixedCurrency="UnitOfMeasurement.ARGN" />
                </dd>
                <dd v-else-if="closeQuoteState.status === 'loading'" class="text-right">Calculating...</dd>
                <dd v-else class="text-right">Unavailable</dd>
                <template v-if="closeQuote">
                  <dt class="mt-1 border-t border-slate-200 pt-2 font-semibold">Amount removed from wallet</dt>
                  <dd class="mt-1 border-t border-slate-200 pt-2 text-right font-mono font-semibold tabular-nums">
                    <FormattedMoney
                      :microgons="closeQuote.requiredWalletBalanceMicrogons"
                      :fixedCurrency="UnitOfMeasurement.ARGN"
                    />
                  </dd>
                </template>
              </dl>
              <p v-if="closeQuoteState.status === 'error'" class="mt-3 text-red-700">
                {{ closeQuoteState.error }}
              </p>
              <button
                v-if="closeQuoteState.status === 'error'"
                class="border-argon-600 text-argon-600 hover:bg-argon-600/5 mt-3 w-full cursor-pointer rounded-md border px-5 py-2 font-semibold"
                @click="retryCloseQuote"
              >
                Retry fee estimate
              </button>
              <p v-if="closeWalletIsInsufficient" class="mt-3 text-red-700">
                Your Internal App Wallet needs

                <FormattedMoney
                  :microgons="closeQuote!.requiredWalletBalanceMicrogons"
                  :fixedCurrency="UnitOfMeasurement.ARGN"
                />
                to continue. It currently has
                <FormattedMoney
                  :microgons="closeQuote!.availableWalletBalanceMicrogons"
                  :fixedCurrency="UnitOfMeasurement.ARGN"
                />
                available.
              </p>
              <button
                :disabled="!canSubmitClose"
                class="bg-argon-600 hover:bg-argon-700 mt-4 w-full cursor-pointer rounded-md px-5 py-2 font-semibold text-white disabled:cursor-default disabled:opacity-40"
                @click="confirmClose"
              >
                Confirm Repayment
              </button>
            </template>
            <PopoverArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
          </PopoverContent>
        </PopoverPortal>
      </PopoverRoot>
    </template>
    <template #default="{ floatingZIndex }">
      <div class="px-10 py-5">
        <PopoverRoot v-model:open="lockedBitcoinPopoverOpen">
          <div class="group relative flex w-fit flex-wrap items-baseline gap-x-2">
            <h1 class="text-2xl font-bold text-slate-700 group-hover:text-slate-600">
              {{ satToBtcNm(liquid.isClosed ? liquid.originalSatoshis : liquid.satoshis).format('0,0.[00000000]') }}
              BTC Locked
            </h1>
            <PopoverAnchor as-child>
              <span class="inline-flex items-center gap-x-2">
                <template v-if="lockedBitcoinSourceLabel">
                  <span class="text-2xl font-light text-slate-400">&middot;</span>
                  <span class="text-2xl font-light text-slate-500 group-hover:text-slate-600">
                    {{ lockedBitcoinSourceLabel }}
                  </span>
                </template>
                <ChevronDownIcon class="-ml-1 size-5 text-slate-400 group-hover:text-slate-600" />
              </span>
            </PopoverAnchor>
            <PopoverTrigger as-child>
              <button class="absolute inset-0 z-10 cursor-pointer" title="Show locked Bitcoin details" />
            </PopoverTrigger>
          </div>
          <div v-if="hasFlexibleBitcoin" class="mt-1 text-sm font-semibold tracking-wide text-slate-400 uppercase">
            Flexible
            <template v-if="flexibleBitcoinDisplacementPercent !== undefined">
              &middot;
              <FormattedPercent :value="flexibleBitcoinDisplacementPercent" />
              displaced
            </template>
          </div>
          <PopoverPortal>
            <PopoverContent
              side="bottom"
              :sideOffset="8"
              :collisionPadding="24"
              :style="{ zIndex: floatingZIndex }"
              class="w-max rounded-md border border-gray-800/20 bg-white px-5 py-4 text-sm text-slate-600 shadow-xl"
            >
              <h2 class="border-b border-slate-200 pb-2 font-bold text-slate-700">Locked Bitcoin</h2>
              <table class="w-full text-left">
                <thead class="sr-only">
                  <tr>
                    <th>Vault</th>
                    <th>Bitcoin</th>
                    <th>Expiration</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="lockedBitcoin in lockedBitcoinRows"
                    :key="lockedBitcoin.lockId"
                    class="border-b border-slate-200 last:border-b-0"
                  >
                    <td class="py-3 pr-3 whitespace-nowrap">
                      <div>Vault: {{ lockedBitcoin.vaultName }}</div>
                      <span v-if="lockedBitcoin.isFlexible" class="font-semibold text-slate-500">Flexible</span>
                    </td>
                    <td class="px-3 py-3 text-right whitespace-nowrap">
                      {{ satToBtcNm(lockedBitcoin.satoshis).format('0,0.[00000000]') }} BTC
                    </td>
                    <td class="px-3 py-3 whitespace-nowrap">
                      <span
                        v-if="lockedBitcoin.record?.scriptDetails && lockedBitcoin.expirationDays !== undefined"
                        :title="dayjs(bitcoinLocks.getLockExpirationTime(lockedBitcoin.record)).format('MMM D, YYYY')"
                      >
                        <template v-if="lockedBitcoin.expirationDays <= 0">Expired</template>
                        <template v-else>
                          Expires in {{ lockedBitcoin.expirationDays }}
                          {{ lockedBitcoin.expirationDays === 1 ? 'day' : 'days' }}
                        </template>
                      </span>
                      <span v-else>Expiration unavailable</span>
                      <span
                        v-if="lockedBitcoin.record?.status === BitcoinLockStatus.LockFunded"
                        class="ml-1 inline-flex"
                      >
                        (
                        <button
                          type="button"
                          :title="`Renew Bitcoin Lock #${lockedBitcoin.lockId}`"
                          :disabled="
                            !isLockStateReady ||
                            !lockedBitcoin.record.scriptDetails ||
                            !!lockedBitcoin.record.activeReleaseId ||
                            !!actionUnavailableReason
                          "
                          class="text-argon-600 cursor-pointer font-semibold disabled:cursor-default disabled:opacity-40"
                          @click="extendLock(lockedBitcoin.lockId)"
                        >
                          renew
                        </button>
                        )
                      </span>
                    </td>
                  </tr>
                </tbody>
              </table>
              <PopoverArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
            </PopoverContent>
          </PopoverPortal>
        </PopoverRoot>

        <section class="border-argon-600/30 mt-6 rounded-md border">
          <div class="flex flex-row py-6 text-center">
            <div class="w-1/3 px-3">
              <header class="text-sm font-bold opacity-40">LIQUIDITY RECEIVED</header>
              <div data-testid="BitcoinLiquid.details.receivedLiquidity" class="py-1 text-2xl font-bold text-slate-600">
                <FormattedMoney
                  :microgons="financialPosition?.receivedLiquidity ?? liquid.receivedLiquidity"
                  :fixedCurrency="UnitOfMeasurement.ARGN"
                />
              </div>
              <TooltipProvider v-if="liquid.pendingLiquidity" :delayDuration="100">
                <TooltipRoot>
                  <TooltipTrigger as-child>
                    <button
                      class="inline-flex cursor-pointer items-center gap-x-1 text-sm text-slate-500 hover:text-slate-700"
                    >
                      <FormattedMoney :microgons="liquid.pendingLiquidity" :fixedCurrency="UnitOfMeasurement.ARGN" />
                      still minting
                      <InformationCircleIcon class="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipPortal>
                    <TooltipContent
                      side="bottom"
                      align="start"
                      :sideOffset="8"
                      :collisionPadding="24"
                      :style="{ zIndex: floatingZIndex }"
                      class="w-90 rounded-md border border-gray-800/20 bg-white px-5 py-4 text-left text-sm text-slate-600 shadow-xl"
                    >
                      <h2 class="border-b border-slate-200 pb-2 font-bold text-slate-700">Pending mint schedule</h2>
                      <div class="mt-3 flex items-baseline justify-between gap-6">
                        <span class="text-slate-500">Next daily payout</span>
                        <span class="font-medium whitespace-nowrap text-slate-600">
                          <FormattedMoney
                            :microgons="liquid.expectedMintPerFrame"
                            :fixedCurrency="UnitOfMeasurement.ARGN"
                          />
                        </span>
                      </div>
                      <div v-if="liquid.estimatedMintFramesRemaining" class="mt-1 flex justify-between gap-6">
                        <span class="text-slate-500">
                          {{ liquid.estimatedMintFramesRemaining }} daily
                          {{ liquid.estimatedMintFramesRemaining === 1 ? 'payout' : 'payouts' }} remaining
                        </span>
                        <span class="font-medium whitespace-nowrap text-slate-600">
                          About {{ estimatedMintCompletionDate }}
                        </span>
                      </div>
                      <p class="mt-3 border-t border-slate-200 pt-3 text-sm text-slate-500">
                        Network minting capacity can delay payouts.
                      </p>
                      <TooltipArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
                    </TooltipContent>
                  </TooltipPortal>
                </TooltipRoot>
              </TooltipProvider>
              <div v-else class="text-sm text-slate-500">Added to your wallet</div>
            </div>
            <div class="min-h-full min-w-px bg-slate-600/20" />
            <div class="w-1/3 px-3">
              <header class="text-sm font-bold opacity-40">
                <PopoverRoot v-if="disbursementHistory.length">
                  <PopoverTrigger as-child>
                    <button
                      type="button"
                      class="inline-flex cursor-pointer items-center gap-x-1 hover:text-slate-600"
                      aria-label="View distribution history"
                    >
                      DISBURSEMENTS
                      <ChevronDownIcon class="size-4" />
                    </button>
                  </PopoverTrigger>
                  <PopoverPortal>
                    <PopoverContent
                      side="bottom"
                      align="start"
                      :sideOffset="8"
                      :collisionPadding="24"
                      :style="{ zIndex: floatingZIndex }"
                      class="w-90 rounded-md border border-gray-800/20 bg-white px-5 py-4 text-left text-sm font-normal text-slate-600 shadow-xl"
                    >
                      <h2 class="border-b border-slate-200 pb-2 font-bold text-slate-700">Distribution history</h2>
                      <ol class="max-h-80 overflow-y-auto">
                        <li
                          v-for="receipt in disbursementHistory"
                          :key="`${receipt.blockHash}:${receipt.extrinsicIndex}:${receipt.collectionIndex}`"
                          class="flex items-baseline justify-between gap-x-6 border-b border-slate-100 py-2 last:border-b-0"
                        >
                          <span class="text-slate-500">
                            {{ dayjs(receipt.blockTime).format('MMM D, YYYY h:mm A') }}
                          </span>
                          <strong class="whitespace-nowrap text-slate-700">
                            <FormattedMoney :microgons="receipt.bitcoinEarningsByLiquid![liquid.liquidId]" />
                          </strong>
                        </li>
                      </ol>
                      <PopoverArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
                    </PopoverContent>
                  </PopoverPortal>
                </PopoverRoot>
                <template v-else>DISBURSEMENTS</template>
              </header>
              <div
                v-if="financialPosition?.paidIncome !== undefined"
                data-testid="BitcoinLiquid.details.disbursements"
                class="py-1 text-2xl font-bold text-slate-600"
              >
                <FormattedMoney :microgons="financialPosition.paidIncome" />
              </div>
              <div
                v-else
                data-testid="BitcoinLiquid.details.disbursements"
                class="py-1 text-2xl font-bold text-slate-400"
              >
                &mdash;
              </div>
              <div
                v-if="financialPosition?.disbursementsAreComplete === false || bitcoinFissions.data.disbursementError"
                class="text-sm text-slate-500"
                :title="bitcoinFissions.data.disbursementError?.message"
              >
                Collected earnings · Partial
              </div>
              <div v-else class="text-sm text-slate-500">Collected earnings to date</div>
            </div>
            <div class="min-h-full min-w-px bg-slate-600/20" />
            <div class="w-1/3 px-3">
              <header class="text-sm font-bold opacity-40">{{ config.returnMetric }}</header>
              <div data-testid="BitcoinLiquid.details.return" class="py-1 text-2xl font-bold text-slate-600">
                <Returns :returns="liquidReturns" :showLabel="false" />
              </div>
              <div class="text-sm text-slate-500">Since this Liquid opened</div>
            </div>
          </div>
        </section>

        <section v-if="!isClosed" class="mt-6">
          <div class="flex items-center gap-x-1 border-b border-slate-200 pb-2">
            <h2 class="text-sm font-bold opacity-40">RATCHET OPPORTUNITY</h2>
            <TooltipProvider :delayDuration="100">
              <TooltipRoot>
                <TooltipTrigger as-child>
                  <button
                    type="button"
                    class="cursor-help text-slate-400 hover:text-slate-600"
                    title="What is a ratchet?"
                  >
                    <InformationCircleIcon class="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipPortal>
                  <TooltipContent
                    side="bottom"
                    :sideOffset="0"
                    :collisionPadding="24"
                    :style="{ zIndex: floatingZIndex }"
                    class="w-80 rounded-md border border-gray-800/20 bg-white px-4 py-3 text-sm text-slate-600 shadow-xl"
                  >
                    A ratchet updates the Liquid to Bitcoin's latest price. A higher price can unlock more Argons; a
                    lower price lets you keep the difference and restores room for a future upward ratchet.
                    <TooltipArrow :width="18" :height="9" class="-mt-px fill-white stroke-gray-400/30" />
                  </TooltipContent>
                </TooltipPortal>
              </TooltipRoot>
            </TooltipProvider>
          </div>
          <article class="border-b border-slate-200 py-3">
            <PopoverRoot v-model:open="ratchetPopoverOpen">
              <div class="flex items-start gap-x-5">
                <div class="min-w-0 grow">
                  <div class="flex items-baseline gap-x-2">
                    <strong class="text-slate-700">
                      <FormattedMoney :microgons="prospectiveLiquidity" :fixedCurrency="UnitOfMeasurement.ARGN" />
                    </strong>
                    <!-- prettier-ignore -->
                    <span class="text-sm text-slate-400">(BTC change <FormattedPercent :value="ratchetPercent" :showSign="true" />)</span>
                  </div>
                </div>
                <div v-if="ratchetPreview || ratchetTransaction.status !== 'idle'" class="text-right text-sm">
                  <div class="flex justify-end gap-x-2 font-semibold">
                    <span v-if="ratchetPocketed" class="text-slate-600">
                      Would pocket
                      <FormattedMoney :microgons="ratchetPocketed" :fixedCurrency="UnitOfMeasurement.ARGN" />
                    </span>
                    <span v-else-if="ratchetPreview?.amountToMint" class="text-slate-600">
                      Would unlock

                      <FormattedMoney
                        :microgons="ratchetPreview.amountToMint"
                        :fixedCurrency="UnitOfMeasurement.ARGN"
                      />
                    </span>
                    <span
                      v-if="ratchetPreview?.canRatchet && (ratchetPreview.amountToMint || ratchetPocketed)"
                      class="text-slate-400"
                    >
                      &middot;
                    </span>
                    <span
                      v-if="ratchetPreview?.canRatchet && ratchetQuoteState.status === 'loading'"
                      class="font-normal text-slate-400"
                    >
                      Calculating fees...
                    </span>
                    <span v-else-if="ratchetPreview?.canRatchet && ratchetQuote" class="font-normal text-slate-500">
                      <FormattedMoney :microgons="ratchetQuote.feeMicrogons" :fixedCurrency="UnitOfMeasurement.ARGN" />
                      fees
                    </span>
                    <span
                      v-else-if="ratchetPreview?.canRatchet && (ratchetPreview.amountToMint || ratchetPocketed)"
                      class="font-normal text-slate-500"
                    >
                      Fees unavailable
                    </span>
                  </div>
                  <PopoverPortal>
                    <PopoverContent
                      data-testid="BitcoinLiquidDetailOverlay.ratchetReview"
                      aria-label="Liquid ratchet"
                      side="top"
                      align="end"
                      :alignOffset="0"
                      :sideOffset="4"
                      :collisionPadding="24"
                      :style="{ zIndex: floatingZIndex }"
                      class="w-110 rounded-md border border-gray-800/20 bg-white px-5 py-4 text-sm text-slate-600 shadow-xl"
                    >
                      <template v-if="ratchetTransaction.status === 'pending'">
                        <h2 class="font-bold text-slate-700">Ratcheting Liquid</h2>
                        <TransactionProgress
                          :progress="ratchetTransaction.progressPct"
                          :label="ratchetTransaction.progressLabel"
                          class="mt-3"
                        />
                        <p class="mt-3 text-slate-400">You can close this window without stopping the transaction.</p>
                      </template>
                      <template v-else-if="ratchetTransaction.status === 'error'">
                        <h2 class="font-bold text-slate-700">
                          {{
                            ratchetTransaction.retryAction === 'resume'
                              ? 'Ratchet completed on-chain'
                              : 'Ratchet failed'
                          }}
                        </h2>
                        <p class="mt-2 text-red-700">{{ ratchetTransaction.error }}</p>
                        <button
                          :disabled="ratchetTransaction.retryAction !== 'resume' && !canSubmitRatchet"
                          class="bg-argon-600 hover:bg-argon-700 mt-4 w-full cursor-pointer rounded-md px-5 py-2 font-semibold text-white disabled:cursor-default disabled:opacity-40"
                          @click="retryRatchet"
                        >
                          {{ ratchetTransaction.retryAction === 'resume' ? 'Finish Ratchet' : 'Try Again' }}
                        </button>
                      </template>
                      <template v-else-if="ratchetPreview">
                        <h2 class="font-bold text-slate-700">Review this ratchet</h2>
                        <p v-if="ratchetPercent > 0 && ratchetPreview.amountToMint" class="mt-2">
                          Unlock
                          <strong>
                            <FormattedMoney
                              :microgons="ratchetPreview.amountToMint"
                              :fixedCurrency="UnitOfMeasurement.ARGN"
                            />
                          </strong>
                          additional liquidity at the new Bitcoin price.
                        </p>
                        <p v-else-if="ratchetPocketed" class="mt-2">
                          Keep
                          <strong>
                            <FormattedMoney :microgons="ratchetPocketed" :fixedCurrency="UnitOfMeasurement.ARGN" />
                          </strong>
                          and reset this Liquid to the lower Bitcoin floor.
                        </p>
                        <p v-if="ratchetPreview.amountToBurn" class="mt-3 text-slate-500">
                          A downward ratchet requires
                          <strong class="font-semibold text-slate-700">
                            <FormattedMoney
                              :microgons="ratchetPreview.amountToBurn"
                              :fixedCurrency="UnitOfMeasurement.ARGN"
                            />
                          </strong>
                          in your wallet to be burned and re-minted at the lower Liquid amount.
                        </p>
                        <p v-if="ratchetQuoteState.status !== 'error'" class="mt-3 text-slate-500">
                          <template v-if="ratchetQuote">
                            This ratchet costs
                            <strong class="font-semibold text-slate-700">
                              <FormattedMoney
                                :microgons="ratchetQuote.feeMicrogons"
                                :fixedCurrency="UnitOfMeasurement.ARGN"
                              />
                            </strong>
                            in fees.
                          </template>
                          <template v-else>Calculating transaction cost...</template>
                        </p>
                        <p v-if="ratchetQuoteState.status === 'error'" class="mt-3 text-red-700">
                          {{ ratchetQuoteState.error }}
                        </p>
                        <button
                          v-if="ratchetQuoteState.status === 'error'"
                          class="border-argon-600 text-argon-600 hover:bg-argon-600/5 mt-3 w-full cursor-pointer rounded-md border px-5 py-2 font-semibold"
                          @click="retryRatchetQuote"
                        >
                          Retry fee estimate
                        </button>
                        <p v-if="ratchetWalletIsInsufficient" class="mt-3 text-red-700">
                          Your Internal App Wallet needs

                          <FormattedMoney
                            :microgons="ratchetQuote!.requiredWalletBalanceMicrogons"
                            :fixedCurrency="UnitOfMeasurement.ARGN"
                          />
                          to continue. It currently has

                          <FormattedMoney
                            :microgons="ratchetQuote!.availableWalletBalanceMicrogons"
                            :fixedCurrency="UnitOfMeasurement.ARGN"
                          />
                          available.
                        </p>
                        <p v-if="ratchetPreview.skippedFissionIds.length" class="mt-3 text-slate-500">
                          This ratchet uses only the locked Bitcoin that currently meets the minimum price change.
                        </p>
                        <p v-if="ratchetPreview.lockChanges.length" class="mt-3 text-slate-500">
                          {{ ratchetPreview.lockChanges.length }} lock{{
                            ratchetPreview.lockChanges.length === 1 ? '' : 's'
                          }}
                          will be resecuritized as part of this ratchet.
                        </p>
                        <button
                          :disabled="!canSubmitRatchet"
                          class="bg-argon-600 hover:bg-argon-700 mt-4 w-full cursor-pointer rounded-md px-5 py-2 font-semibold text-white disabled:cursor-default disabled:opacity-40"
                          @click="confirmRatchet"
                        >
                          Confirm Ratchet
                        </button>
                      </template>
                      <PopoverArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
                    </PopoverContent>
                  </PopoverPortal>
                </div>
              </div>
              <div class="flex items-end gap-x-5" :class="ratchetPreview ? 'mt-1' : ''">
                <p v-if="ratchetState.status === 'loading'" class="min-w-0 grow text-sm text-slate-500">
                  Checking the latest price, eligible locked Bitcoin, and vault capacity.
                </p>
                <p v-else-if="!isRatchetAvailable" class="min-w-0 grow text-sm text-slate-500">
                  {{ ratchetUnavailableReason }}
                </p>
                <p v-else-if="ratchetPercent > 0" class="min-w-0 grow text-sm text-slate-500">
                  Bitcoin's higher price lets the same locked Bitcoin unlock more liquidity.
                </p>
                <p v-else class="min-w-0 grow text-sm text-slate-500">
                  A lower floor lets you keep the difference and restores room for a future upward ratchet.
                </p>
                <PopoverAnchor as-child>
                  <span class="inline-flex">
                    <TooltipProvider :delayDuration="100">
                      <TooltipRoot>
                        <TooltipTrigger as-child>
                          <span class="inline-flex">
                            <PopoverTrigger as-child>
                              <button
                                data-testid="BitcoinLiquidDetailOverlay.openRatchetReview"
                                :disabled="
                                  !!actionUnavailableReason ||
                                  ((!isRatchetAvailable || !ratchetPreview) && ratchetTransaction.status !== 'pending')
                                "
                                class="border-argon-600 text-argon-600 hover:bg-argon-600/5 inline-flex cursor-pointer items-center gap-x-1 rounded border px-3 text-sm leading-5 font-semibold whitespace-nowrap disabled:cursor-not-allowed disabled:border-slate-300 disabled:text-slate-300"
                              >
                                {{ ratchetTransaction.status === 'pending' ? 'Ratcheting...' : 'Start Ratchet' }}
                                <InformationCircleIcon
                                  v-if="!isRatchetAvailable && ratchetState.status !== 'loading'"
                                  class="size-4"
                                />
                              </button>
                            </PopoverTrigger>
                          </span>
                        </TooltipTrigger>
                        <TooltipPortal v-if="!isRatchetAvailable && ratchetState.status !== 'loading'">
                          <TooltipContent
                            side="top"
                            align="end"
                            :sideOffset="8"
                            :collisionPadding="24"
                            :style="{ zIndex: floatingZIndex }"
                            class="w-80 rounded-md border border-gray-800/20 bg-white px-4 py-3 text-sm text-slate-600 shadow-xl"
                          >
                            {{ ratchetUnavailableReason }}
                            <TooltipArrow :width="18" :height="9" class="-mt-px fill-white stroke-gray-400/30" />
                          </TooltipContent>
                        </TooltipPortal>
                      </TooltipRoot>
                    </TooltipProvider>
                  </span>
                </PopoverAnchor>
              </div>
            </PopoverRoot>
          </article>
        </section>

        <section v-if="closeHistoryEntry || recentHistory.length" class="mt-6 border-b border-slate-200">
          <h2 class="pb-2 text-sm font-bold opacity-40">HISTORY</h2>
          <div class="border-t border-slate-200">
            <BitcoinLiquidHistoryRow
              v-if="closeHistoryEntry"
              :entry="closeHistoryEntry"
              :totalFissionCount="liquid.fissions.length"
              :zIndex="floatingZIndex"
              detailsMode="hover"
            />
            <BitcoinLiquidHistoryRow
              v-for="entry in recentHistory"
              :key="entry.key"
              :entry="entry"
              :totalFissionCount="liquid.fissions.length"
              :zIndex="floatingZIndex"
              detailsMode="hover"
              @viewPaydown="emit('viewPaydown', $event)"
            />
          </div>
        </section>
      </div>
      <div class="sticky bottom-0 flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-white px-10 py-4">
        <PopoverRoot v-if="fullHistory.length > 3">
          <PopoverTrigger as-child>
            <button class="text-argon-600 cursor-pointer text-sm">Show full history</button>
          </PopoverTrigger>
          <PopoverPortal>
            <PopoverContent
              side="top"
              align="start"
              :sideOffset="8"
              :collisionPadding="24"
              :style="{ zIndex: floatingZIndex }"
              class="max-h-[var(--reka-popover-content-available-height)] w-150 overflow-y-auto rounded-md border border-gray-800/20 bg-white px-6 py-4 text-sm shadow-xl"
            >
              <h2 class="border-b border-slate-200 pb-2 font-bold text-slate-700">Full history</h2>
              <BitcoinLiquidHistoryRow
                v-for="entry in fullHistory"
                :key="entry.key"
                :entry="entry"
                :totalFissionCount="liquid.fissions.length"
                :zIndex="floatingZIndex + 1"
                detailsMode="inline"
                @viewPaydown="emit('viewPaydown', $event)"
              />
              <PopoverArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
            </PopoverContent>
          </PopoverPortal>
        </PopoverRoot>
        <span v-if="fullHistory.length <= 3" />
        <div class="flex flex-wrap items-center gap-3">
          <button
            v-if="!isClosed && canPayDown"
            type="button"
            class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-5 py-2 font-semibold whitespace-nowrap text-white"
            @click="emit('paydown', liquid)"
          >
            Pay Down at a Discount
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-md border border-slate-300 px-6 py-2 font-semibold text-slate-600 hover:bg-slate-50"
            @click="closeOverlay"
          >
            Done
          </button>
        </div>
      </div>
    </template>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import FormattedPercent from '../components/FormattedPercent.vue';
import MoreIcon from '../assets/more.svg';
import { bigIntMax, SATOSHIS_PER_BITCOIN, UnitOfMeasurement } from '@argonprotocol/apps-core';
import { ArrowPathIcon, ChevronDownIcon, InformationCircleIcon } from '@heroicons/vue/24/outline';
import dayjs from 'dayjs';
import {
  DropdownMenuArrow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  PopoverAnchor,
  PopoverArrow,
  PopoverContent,
  PopoverPortal,
  PopoverRoot,
  PopoverTrigger,
  TooltipArrow,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from 'reka-ui';
import * as Vue from 'vue';

import BitcoinLiquidHistoryRow, {
  type BitcoinLiquidPaydownHistoryEntry,
} from '../components/BitcoinLiquidHistoryRow.vue';
import TransactionProgress from '../components/TransactionProgress.vue';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import type { IBitcoinLiquidFinancialPosition } from '../interfaces/IFinancialPosition.ts';
import type { BitcoinLiquid } from '../lib/BitcoinLiquid.ts';
import { getTransactionFailureMessage, type TransactionInfo } from '../lib/TransactionInfo.ts';
import type { IBitcoinLiquidRatchetPreview } from '../lib/txs/BitcoinLiquid.ratchet.ts';
import { createNumeralHelpers } from '../lib/numeral.ts';

import { getCurrency } from '../stores/currency.ts';
import { useFinancials } from '../stores/financials.ts';
import { useMarketStabilizers } from '../stores/marketStabilizers.ts';
import Returns from '../components/Returns.vue';
import { calculatePositionReturn } from '../lib/financials/index.ts';
import { getBitcoinFissions, getBitcoinLocks, getBitcoinTransactionOperations } from '../stores/bitcoin.ts';
import { getConfig } from '../stores/config.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { getMyVault, getVaults } from '../stores/vaults.ts';
import { getWalletKeys } from '../stores/wallets.ts';
import OverlayBase from './OverlayBase.vue';
import basicEmitter from '../emitters/basicEmitter.ts';

type LiquidDetailsLoadState<Value> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; value: Value }
  | { status: 'error'; error: string };

type LiquidDetailsTransactionState =
  | { status: 'idle' }
  | { status: 'pending'; progressPct: number; progressLabel: string }
  | { status: 'error'; error: string; retryAction: 'resubmit' | 'resume' };

interface BitcoinLiquidRatchetDetails {
  rate: bigint;
  preview: IBitcoinLiquidRatchetPreview;
}

interface BitcoinLiquidTransactionQuote {
  feeMicrogons: bigint;
  requiredWalletBalanceMicrogons: bigint;
  availableWalletBalanceMicrogons: bigint;
}

const props = defineProps<{
  liquid: BitcoinLiquid;
  canPayDown?: boolean;
}>();

const emit = defineEmits<{
  close: [];
  paydown: [liquid: BitcoinLiquid];
  viewPaydown: [admissionFrame: number];
}>();

const currency = getCurrency();
const config = getConfig();
const financials = useFinancials();
const bitcoinFissions = getBitcoinFissions();
const bitcoinLocks = getBitcoinLocks();
const market = useMarketStabilizers();
const { bitcoinLiquidClose, bitcoinLiquidRatchet } = getBitcoinTransactionOperations();
const vaults = getVaults();
const myVault = getMyVault();
const walletKeys = getWalletKeys();
const { satToBtcNm } = createNumeralHelpers(currency);

const liquid = Vue.toRef(props, 'liquid');
const isClosed = Vue.computed(() => liquid.value.isClosed);
const lockedBitcoinPopoverOpen = Vue.ref(false);
const isLockStateReady = Vue.computed(
  () => bitcoinLocks.data.readiness === 'ready' && bitcoinLocks.data.oracleBitcoinBlockHeight > 0,
);
const bitcoinSettlementPendingReason =
  "This Liquid's Bitcoin is updating internally. Ratchet and Close will be available when the update is complete.";
const isBitcoinSettlementPending = Vue.computed(() =>
  liquid.value.fissions.some(fission => bitcoinLocks.getLockById(fission.lockId)?.activeReleaseId !== undefined),
);
const actionUnavailableReason = Vue.computed(() => {
  if (
    bitcoinFissions.data.blockedRepaymentLiquidIds.has(liquid.value.liquidId) ||
    (liquid.value.activeFissions.length > 0 &&
      liquid.value.activeFissions.every(fission => fission.isReservedForRepayment))
  ) {
    return 'A Stabilizer Buy is repaying this Liquid. Ratchet and Close will be available after it settles.';
  }
  if (isBitcoinSettlementPending.value) return bitcoinSettlementPendingReason;
  return '';
});
const financialPosition = Vue.computed(() =>
  financials.financialPositionAggregate.groupSummaries.bitcoin.positions.find(
    (position): position is IBitcoinLiquidFinancialPosition =>
      position.kind === 'bitcoin-liquid' && position.liquidId === liquid.value.liquidId,
  ),
);
const liquidReturns = Vue.computed(() =>
  calculatePositionReturn(
    financialPosition.value ? [financialPosition.value] : [],
    financials.financialPositionAggregate.groupSummaries.bitcoin,
  ),
);
const closeHistoryEntry = Vue.computed(
  () => financialPosition.value?.liquid.closeHistoryEntry ?? liquid.value.closeHistoryEntry,
);
const disbursementHistory = Vue.computed(() =>
  bitcoinFissions.data.collections
    .filter(receipt => (receipt.bitcoinEarningsByLiquid?.[liquid.value.liquidId] ?? 0n) > 0n)
    .toSorted(
      (left, right) =>
        right.blockNumber - left.blockNumber ||
        right.extrinsicIndex - left.extrinsicIndex ||
        right.collectionIndex - left.collectionIndex,
    ),
);
const fullHistory = Vue.computed(() => {
  const paydowns = market.liquidPaydowns
    .filter(paydown => paydown.buy.repayLiquidId === liquid.value.liquidId)
    .map((paydown): BitcoinLiquidPaydownHistoryEntry => {
      const { buy } = paydown;
      let blockTime = buy.purchasedAt ?? buy.purchaseArgonRecognitionBlockTime ?? buy.createdAt;
      if (buy.liquidRepaymentEvent) blockTime = new Date(buy.liquidRepaymentEvent.blockTime);
      return {
        kind: 'paydown',
        key: `paydown:${buy.id}`,
        blockNumber: buy.liquidRepaymentEvent?.blockNumber ?? buy.purchaseArgonRecognitionBlockNumber ?? 0,
        blockTime,
        confirmsAt: buy.admissionFrame === undefined ? undefined : market.dates.releases[buy.admissionFrame],
        paydown,
      };
    });
  const history = financialPosition.value?.liquid.history ?? liquid.value.history;
  return [...history.toReversed(), ...paydowns].sort((left, right) => {
    const leftPending = left.kind === 'paydown' && !left.paydown.buy.liquidRepaymentEvent;
    const rightPending = right.kind === 'paydown' && !right.paydown.buy.liquidRepaymentEvent;
    if (leftPending !== rightPending) return leftPending ? -1 : 1;
    return right.blockNumber - left.blockNumber;
  });
});
const recentHistory = Vue.computed(() => fullHistory.value.slice(0, 3));
const repayableFissions = Vue.computed(() =>
  liquid.value.activeFissions.filter(fission => !fission.isReservedForRepayment),
);
const repaymentAmount = Vue.computed(() =>
  repayableFissions.value.reduce((sum, fission) => sum + fission.calculateRedemptionAmount(currency.priceIndex), 0n),
);
const repayableSatoshis = Vue.computed(() =>
  repayableFissions.value.reduce((sum, fission) => sum + fission.satoshis, 0n),
);
const estimatedMintCompletionDate = Vue.computed(() =>
  dayjs()
    .add(liquid.value.estimatedMintFramesRemaining ?? 0, 'day')
    .format('MMM D'),
);

const lockSummaries = Vue.computed(() => {
  const lockIds = new Set(liquid.value.fissions.map(fission => fission.lockId));
  return financials.liquidAllRecords.filter(summary => summary.lockId !== undefined && lockIds.has(summary.lockId));
});
const lockedBitcoinRows = Vue.computed(() => {
  const byLockId = new Map<
    number,
    {
      lockId: number;
      satoshis: bigint;
      vaultName: string;
      isFlexible: boolean;
      record: IBitcoinLockRecord | undefined;
      expirationDays: number | undefined;
    }
  >();

  const fissions = liquid.value.isClosed ? liquid.value.fissions : liquid.value.activeFissions;
  for (const fission of fissions) {
    if (!liquid.value.isClosed && fission.satoshis <= 0n) continue;
    const existing = byLockId.get(fission.lockId);
    if (existing) {
      existing.satoshis += fission.satoshis;
      continue;
    }

    const record = bitcoinLocks.getLockById(fission.lockId);
    let expirationDays: number | undefined;
    if (isLockStateReady.value && record?.scriptDetails) {
      const expirationTime = bitcoinLocks.getLockExpirationTime(record);
      expirationDays = Math.ceil((expirationTime - Date.now()) / 86_400_000);
    }

    const lock = record ?? lockSummaries.value.find(summary => summary.lockId === fission.lockId)?.record;
    const vaultId = lock?.vaultId;
    let vaultName: string;
    if (vaultId === undefined) {
      vaultName = 'Unknown';
    } else if (vaultId === myVault.vaultId) {
      vaultName = 'Yours';
    } else if (vaults.operatorNamesByVaultId[vaultId] !== undefined) {
      vaultName = vaults.operatorNamesByVaultId[vaultId];
    } else if (config.upstreamOperator?.vaultId === vaultId) {
      vaultName = config.upstreamOperator.name;
    } else {
      vaultName = `#${vaultId}`;
    }

    byLockId.set(fission.lockId, {
      lockId: fission.lockId,
      record,
      expirationDays,
      satoshis: fission.satoshis,
      isFlexible: vaultId === myVault.vaultId && (lock?.isFlexible ?? false),
      vaultName,
    });
  }

  return [...byLockId.values()];
});
const hasFlexibleBitcoin = Vue.computed(() => lockedBitcoinRows.value.some(row => row.isFlexible));
const flexibleBitcoinDisplacementPercent = Vue.computed(() => {
  if (!hasFlexibleBitcoin.value) return;
  return myVault.createdVault?.flexibleSecuritizationDisplacementPercent();
});
const lockedBitcoinSourceLabel = Vue.computed(() => {
  const vaultNames = [...new Set(lockedBitcoinRows.value.map(row => row.vaultName))];
  if (vaultNames.length === 1) return `Vault: ${vaultNames[0]}`;
  if (vaultNames.length > 1) return `${vaultNames.length} Vaults`;
});

const ratchetState = Vue.ref<LiquidDetailsLoadState<BitcoinLiquidRatchetDetails>>({ status: 'idle' });
const ratchetQuoteState = Vue.shallowRef<
  LiquidDetailsLoadState<
    BitcoinLiquidTransactionQuote & { prepared: Awaited<ReturnType<typeof bitcoinLiquidRatchet.prepare>> }
  >
>({ status: 'idle' });
const ratchetTransaction = Vue.ref<LiquidDetailsTransactionState>({ status: 'idle' });
const ratchetPopoverOpen = Vue.ref(false);

const ratchetDetails = Vue.computed(() =>
  ratchetState.value.status === 'ready' ? ratchetState.value.value : undefined,
);
const ratchetPreview = Vue.computed(() => ratchetDetails.value?.preview);
const ratchetQuote = Vue.computed(() =>
  ratchetQuoteState.value.status === 'ready' ? ratchetQuoteState.value.value : undefined,
);
const ratchetRate = Vue.computed(() => {
  if (ratchetDetails.value) return ratchetDetails.value.rate;
  if (!currency.priceIndex.btcUsdPrice) return 0n;

  return currency.priceIndex.getSatoshiPriceInTargetMicrogons(SATOSHIS_PER_BITCOIN);
});
const ratchetPercent = Vue.computed(() =>
  ratchetRate.value
    ? liquid.value.getRatchetStatus({
        microgonsAtTargetPerBtc: ratchetRate.value,
        minimumRatchetPercent: bitcoinFissions.data.minimumRatchetPercent,
      }).percent
    : 0,
);
const isRatchetAvailable = Vue.computed(() => !actionUnavailableReason.value && !!ratchetPreview.value?.canRatchet);
const ratchetUnavailableReason = Vue.computed(() => {
  if (actionUnavailableReason.value) return actionUnavailableReason.value;
  if (ratchetState.value.status === 'error') return ratchetState.value.error;
  if (ratchetState.value.status !== 'ready' || ratchetState.value.value.preview.canRatchet) return '';

  return (
    ratchetState.value.value.preview.errors[0] ??
    `No locked Bitcoin has reached the minimum ${bitcoinFissions.data.minimumRatchetPercent}% price change.`
  );
});
const ratchetPocketed = Vue.computed(() => {
  const preview = ratchetPreview.value;
  if (!preview || preview.newLiquidity >= preview.sourceLiquidity) return 0n;

  return preview.sourceLiquidity - preview.newLiquidity;
});
const prospectiveLiquidity = Vue.computed(() => {
  const preview = ratchetPreview.value;
  if (!preview) return liquid.value.liquidityPromised;
  return liquid.value.liquidityPromised - preview.sourceLiquidity + preview.newLiquidity;
});
const ratchetWalletIsInsufficient = Vue.computed(
  () =>
    !!ratchetQuote.value &&
    ratchetQuote.value.availableWalletBalanceMicrogons < ratchetQuote.value.requiredWalletBalanceMicrogons,
);
const canSubmitRatchet = Vue.computed(
  () => isRatchetAvailable.value && !!ratchetQuote.value && !ratchetWalletIsInsufficient.value,
);

const closeQuoteState = Vue.shallowRef<
  LiquidDetailsLoadState<
    BitcoinLiquidTransactionQuote & { prepared: Awaited<ReturnType<typeof bitcoinLiquidClose.prepare>> }
  >
>({ status: 'idle' });
const closeTransaction = Vue.ref<LiquidDetailsTransactionState>({ status: 'idle' });
const closePopoverOpen = Vue.ref(false);
const actionsMenuTrigger = Vue.ref<InstanceType<typeof DropdownMenuTrigger>>();

const closeQuote = Vue.computed(() =>
  closeQuoteState.value.status === 'ready' ? closeQuoteState.value.value : undefined,
);
const closeWalletIsInsufficient = Vue.computed(
  () =>
    !!closeQuote.value &&
    closeQuote.value.availableWalletBalanceMicrogons < closeQuote.value.requiredWalletBalanceMicrogons,
);
const canSubmitClose = Vue.computed(
  () => !actionUnavailableReason.value && !!closeQuote.value && !closeWalletIsInsufficient.value,
);

let loadId = 0;
let timeout: ReturnType<typeof setTimeout> | undefined;
const transactionCleanupByState = new Map<Vue.Ref<LiquidDetailsTransactionState>, VoidFunction>();

Vue.watch(
  () => ratchetTransaction.value.status,
  status => {
    if (status !== 'idle') ratchetPopoverOpen.value = true;
  },
);
Vue.watch(
  () => closeTransaction.value.status,
  status => {
    if (status !== 'idle') closePopoverOpen.value = true;
  },
);
Vue.watch(
  () => [currency.priceIndex.btcUsdPrice?.toString(), currency.priceIndex.argonUsdTargetPrice?.toString()],
  () => {
    const actionLoads = [ratchetState.value, ratchetQuoteState.value, closeQuoteState.value];
    if (actionLoads.some(load => load.status === 'loading' || load.status === 'error')) return;

    initializeActions(true);
  },
);

function extendLock(lockId: number): void {
  const lock = bitcoinLocks.getLockById(lockId);
  if (!isLockStateReady.value || !lock?.scriptDetails || actionUnavailableReason.value) return;
  if (lock.status !== BitcoinLockStatus.LockFunded || lock.activeReleaseId) return;

  closeOverlay();
  basicEmitter.emit('openBitcoinLockRenewal', lock);
}

function confirmRatchet(): void {
  if (!canSubmitRatchet.value) return;
  void submitRatchet();
}

function confirmClose(): void {
  if (!canSubmitClose.value) return;
  void submitClose();
}

function retryRatchet(): void {
  if (ratchetTransaction.value.status !== 'error') return;
  if (ratchetTransaction.value.retryAction === 'resume') {
    const txInfo = bitcoinLiquidRatchet.getPendingRatchetTxInfo(liquid.value.liquidId);
    if (txInfo) {
      bitcoinLiquidRatchet.resume(txInfo);
      trackRatchetTransaction(txInfo);
      return;
    }
  }
  initializeActions();
}

function retryClose(): void {
  if (closeTransaction.value.status !== 'error') return;
  if (closeTransaction.value.retryAction === 'resume') {
    const txInfo = bitcoinLiquidClose.getPendingLiquidTxInfo(liquid.value.liquidId);
    if (txInfo) {
      bitcoinLiquidClose.resume(txInfo);
      trackCloseTransaction(txInfo);
      return;
    }
  }
  initializeActions();
}

function retryRatchetQuote(): void {
  const details = ratchetDetails.value;
  if (!details || ratchetQuoteState.value.status === 'loading') return;

  void loadRatchetQuote(liquid.value, details.rate, details.preview, loadId);
}

function retryCloseQuote(): void {
  if (closeQuoteState.value.status === 'loading') return;

  void loadCloseQuote(liquid.value, loadId);
}

function initializeActions(preserveLoadedState = false): void {
  if (preserveLoadedState && (ratchetTransaction.value.status !== 'idle' || closeTransaction.value.status !== 'idle')) {
    return;
  }
  if (preserveLoadedState) {
    loadId += 1;
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
  } else {
    stopTracking();
  }
  if (liquid.value.isClosed) return;

  const pendingClose = bitcoinLiquidClose.getPendingLiquidTxInfo(liquid.value.liquidId);
  if (pendingClose) {
    trackCloseTransaction(pendingClose);
    return;
  }

  const pendingRatchet = bitcoinLiquidRatchet.getPendingRatchetTxInfo(liquid.value.liquidId);
  if (pendingRatchet) {
    trackRatchetTransaction(pendingRatchet);
    return;
  }

  if (actionUnavailableReason.value) return;

  if (ratchetState.value.status !== 'ready') ratchetState.value = { status: 'loading' };
  const currentLiquid = liquid.value;
  const currentLoadId = ++loadId;
  void loadRatchet(currentLiquid, currentLoadId);
  void loadCloseQuote(currentLiquid, currentLoadId);

  timeout = setTimeout(() => {
    if (currentLoadId !== loadId) return;
    if (ratchetState.value.status === 'loading') {
      ratchetState.value = { status: 'error', error: 'The latest ratchet availability check did not respond.' };
    }
    if (ratchetQuoteState.value.status === 'loading') {
      ratchetQuoteState.value = { status: 'error', error: 'The ratchet transaction quote did not respond.' };
    }
    if (closeQuoteState.value.status === 'loading') {
      closeQuoteState.value = { status: 'error', error: 'The close transaction quote did not respond.' };
    }
  }, 10_000);
}

async function submitRatchet(): Promise<void> {
  const currentLiquid = liquid.value;
  const ratchetDetailsValue = ratchetState.value.status === 'ready' ? ratchetState.value.value : undefined;
  if (!ratchetDetailsValue?.preview.canRatchet || ratchetTransaction.value.status === 'pending') return;

  ratchetTransaction.value = { status: 'pending', progressPct: 0, progressLabel: 'Preparing transaction...' };
  try {
    const txInfo = await bitcoinLiquidRatchet.submit(
      {
        liquidId: currentLiquid.liquidId,
        microgonsAtTargetPerBtc: ratchetDetailsValue.rate,
        txSigner: ratchetQuote.value!.prepared.txSigner,
      },
      ratchetQuote.value!.prepared,
    );
    if (liquid.value.liquidId !== currentLiquid.liquidId) return;
    trackRatchetTransaction(txInfo);
  } catch (error) {
    if (liquid.value.liquidId !== currentLiquid.liquidId) return;
    ratchetTransaction.value = {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unable to ratchet this Liquid.',
      retryAction: 'resubmit',
    };
  }
}

async function submitClose(): Promise<void> {
  const currentLiquid = liquid.value;
  if (closeTransaction.value.status === 'pending') return;

  closeTransaction.value = { status: 'pending', progressPct: 0, progressLabel: 'Preparing transaction...' };
  try {
    const txInfo = await bitcoinLiquidClose.submit(
      {
        liquidId: currentLiquid.liquidId,
        txSigner: closeQuote.value!.prepared.txSigner,
      },
      closeQuote.value!.prepared,
    );
    if (liquid.value.liquidId !== currentLiquid.liquidId) return;
    trackCloseTransaction(txInfo);
  } catch (error) {
    if (liquid.value.liquidId !== currentLiquid.liquidId) return;
    closeTransaction.value = {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unable to close this Liquid.',
      retryAction: 'resubmit',
    };
  }
}

async function loadRatchet(currentLiquid: BitcoinLiquid, currentLoadId: number): Promise<void> {
  const previousState = ratchetState.value;
  try {
    const client = await getMainchainClient(false);
    const rates = await client.query.bitcoinLocks.microgonPerBtcHistory();
    const rate = rates.at(-1)?.[1];
    if (rate === undefined) throw new Error('Network Bitcoin pricing is currently unavailable.');

    const preview = await bitcoinLiquidRatchet.previewRatchet(currentLiquid.liquidId, rate, client);
    if (!isCurrent(currentLiquid, currentLoadId)) return;

    ratchetState.value = { status: 'ready', value: { rate, preview } };
    if (!preview.canRatchet) {
      ratchetQuoteState.value = { status: 'idle' };
      return;
    }

    await loadRatchetQuote(currentLiquid, rate, preview, currentLoadId);
  } catch (error) {
    if (!isCurrent(currentLiquid, currentLoadId)) return;
    if (previousState.status === 'ready') return;
    ratchetState.value = {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unable to check ratchet availability.',
    };
  }
}

async function loadRatchetQuote(
  currentLiquid: BitcoinLiquid,
  rate: bigint,
  preview: IBitcoinLiquidRatchetPreview,
  currentLoadId: number,
): Promise<void> {
  const loadingState = { status: 'loading' } as const;
  const preserveLoadedState = ratchetQuoteState.value.status === 'ready';
  if (!preserveLoadedState) ratchetQuoteState.value = loadingState;
  try {
    const prepared = await bitcoinLiquidRatchet.prepare({
      liquidId: currentLiquid.liquidId,
      microgonsAtTargetPerBtc: rate,
      txSigner: await walletKeys.getLiquidLockingSigner(),
    });
    if (!isCurrent(currentLiquid, currentLoadId)) return;

    const unavailableBalance = prepared.unavailableBalance ?? 0n;
    const existentialDeposit = prepared.includeExistentialDeposit
      ? prepared.client.consts.balances.existentialDeposit
      : 0n;
    ratchetQuoteState.value = {
      status: 'ready',
      value: {
        feeMicrogons: bigIntMax(unavailableBalance - preview.amountToBurn, 0n) + prepared.txFeePlusTip,
        requiredWalletBalanceMicrogons: unavailableBalance + prepared.txFeePlusTip + existentialDeposit,
        availableWalletBalanceMicrogons: prepared.availableBalance,
        prepared,
      },
    };
  } catch (error) {
    if (!isCurrent(currentLiquid, currentLoadId) || preserveLoadedState) return;
    ratchetQuoteState.value = {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unable to quote this ratchet.',
    };
  }
}

async function loadCloseQuote(currentLiquid: BitcoinLiquid, currentLoadId: number): Promise<void> {
  const loadingState = { status: 'loading' } as const;
  const preserveLoadedState = closeQuoteState.value.status === 'ready';
  if (!preserveLoadedState) closeQuoteState.value = loadingState;
  try {
    const prepared = await bitcoinLiquidClose.prepare({
      liquidId: currentLiquid.liquidId,
      txSigner: await walletKeys.getLiquidLockingSigner(),
    });
    if (!isCurrent(currentLiquid, currentLoadId)) return;

    closeQuoteState.value = {
      status: 'ready',
      value: {
        feeMicrogons: prepared.txFeePlusTip,
        requiredWalletBalanceMicrogons: (prepared.unavailableBalance ?? 0n) + prepared.txFeePlusTip,
        availableWalletBalanceMicrogons: prepared.availableBalance,
        prepared,
      },
    };
  } catch (error) {
    if (!isCurrent(currentLiquid, currentLoadId) || preserveLoadedState) return;
    closeQuoteState.value = {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unable to quote closing this Liquid.',
    };
  }
}

function trackRatchetTransaction<Metadata>(txInfo: TransactionInfo<Metadata>): void {
  trackTransaction(txInfo, ratchetTransaction, () => {
    ratchetPopoverOpen.value = false;
    initializeActions();
  });
}

function trackCloseTransaction<Metadata>(txInfo: TransactionInfo<Metadata>): void {
  trackTransaction(txInfo, closeTransaction, closeOverlay);
}

function trackTransaction<Metadata>(
  txInfo: TransactionInfo<Metadata>,
  state: Vue.Ref<LiquidDetailsTransactionState>,
  onComplete: () => void,
): void {
  transactionCleanupByState.get(state)?.();

  state.value = { status: 'pending', progressPct: 0, progressLabel: 'Preparing transaction...' };
  const unsubscribe = txInfo.subscribeToProgress((progress, error) => {
    state.value = error
      ? { status: 'error', error: error.message, retryAction: 'resubmit' }
      : { status: 'pending', progressPct: progress.progressPct, progressLabel: progress.progressMessage };
  });

  let isCurrentTransaction = true;
  transactionCleanupByState.set(state, () => {
    unsubscribe();
    isCurrentTransaction = false;
  });
  void txInfo.waitForPostProcessing.then(
    () => {
      if (!isCurrentTransaction) return;
      const error = txInfo.getStatus().error;
      if (error) {
        state.value = { status: 'error', error: error.message, retryAction: 'resubmit' };
        return;
      }
      onComplete();
    },
    error => {
      if (!isCurrentTransaction) return;
      const shouldResume = txInfo.hasFailedPostProcessing && !getTransactionFailureMessage(txInfo);
      let errorMessage: string;
      if (shouldResume) {
        errorMessage = `The transaction finalized, but the app could not finish updating it. ${error instanceof Error ? error.message : String(error)}`;
      } else if (error instanceof Error) {
        errorMessage = error.message;
      } else {
        errorMessage = 'The transaction did not complete.';
      }

      state.value = {
        status: 'error',
        error: errorMessage,
        retryAction: shouldResume ? 'resume' : 'resubmit',
      };
    },
  );
}

function stopTracking(): void {
  loadId += 1;
  if (timeout) clearTimeout(timeout);
  timeout = undefined;
  transactionCleanupByState.forEach(cleanup => cleanup());
  transactionCleanupByState.clear();
  ratchetState.value = { status: 'idle' };
  ratchetQuoteState.value = { status: 'idle' };
  ratchetTransaction.value = { status: 'idle' };
  closeQuoteState.value = { status: 'idle' };
  closeTransaction.value = { status: 'idle' };
}

function isCurrent(currentLiquid: BitcoinLiquid, currentLoadId: number): boolean {
  return loadId === currentLoadId && liquid.value.liquidId === currentLiquid.liquidId;
}

function closeOverlay(): void {
  stopTracking();
  emit('close');
}

Vue.watch(
  () => liquid.value.liquidId,
  () => initializeActions(),
);
Vue.watch(isClosed, closed => {
  if (closed) stopTracking();
});
Vue.watch(actionUnavailableReason, () => initializeActions());
Vue.watch(
  () =>
    liquid.value.activeFissions
      .filter(fission => !fission.isReservedForRepayment)
      .map(fission =>
        [
          fission.fissionId,
          fission.satoshis,
          fission.microgonsAtTargetPerBtc,
          fission.liquidityPromised,
          fission.ratchetNumber,
          fission.lastUpdatedArgonBlock,
        ].join(':'),
      )
      .join(','),
  () => {
    const transactions = [ratchetTransaction.value, closeTransaction.value];
    if (
      transactions.some(
        transaction =>
          transaction.status === 'pending' || (transaction.status === 'error' && transaction.retryAction === 'resume'),
      )
    )
      return;
    initializeActions();
  },
);
Vue.onMounted(initializeActions);
Vue.onUnmounted(stopTracking);
</script>
