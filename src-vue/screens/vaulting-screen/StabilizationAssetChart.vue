<template>
  <div
    class="stabilization-asset relative min-h-52 w-full grow border border-transparent"
    :class="{ 'is-zero': valueMicrogons === BigInt(0) }"
    :style="{ '--asset-fill': `${$slots.empty ? 0 : Math.min(100, percent.toNumber())}%` }"
  >
    <div v-if="$slots.empty" class="absolute inset-0 flex items-center justify-center">
      <slot name="empty" />
    </div>
    <div class="asset-fill bg-argon-100/70 absolute inset-x-0.5 bottom-px">
      <div
        v-if="!$slots.empty"
        class="asset-content text-argon-600/70 absolute inset-x-0 flex flex-col items-center"
        :class="{ 'opacity-50': valueMicrogons === BigInt(0) }"
      >
        <div class="asset-value text-xl font-bold text-shadow-white text-shadow-xs">
          <slot />
        </div>
        <div class="asset-icon size-10" aria-hidden="true">
          <slot name="icon" />
        </div>
      </div>
    </div>
    <Tooltip v-if="!$slots.empty && overflow > BigInt(0)" asChild side="top">
      <div
        class="asset-overflow bg-argon-600 absolute -top-1.5 left-1/2 z-10 flex -translate-x-1/2 items-center gap-x-1 rounded-sm px-3 py-1 text-sm whitespace-nowrap text-white hover:shadow-lg"
        @pointerenter="parentTooltip?.onClose()"
        @pointerleave="resumeParentTooltip"
        @pointermove.stop
        @click.stop="emit('overflowClick')"
      >
        <ChevronDoubleUpIcon class="size-3" aria-hidden="true" />
        {{ microgonToMoneyNm(overflow).formatCurrency(currency.symbol, 1_000) }}
        <span class="sr-only">over capacity</span>
      </div>
      <template #content>
        This asset is {{ microgonToMoneyNm(overflow).formatCurrency(currency.symbol, 1_000) }} above your vault's
        current target. The bar is capped at 100%, so the label shows the amount above that target.
      </template>
    </Tooltip>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import BigNumber from 'bignumber.js';
import { ChevronDoubleUpIcon } from '@heroicons/vue/24/outline';
import { injectTooltipRootContext } from 'reka-ui';
import Tooltip from '../../components/Tooltip.vue';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';

const currency = getCurrency();
const { microgonToMoneyNm } = createNumeralHelpers(currency);

const parentTooltip = injectTooltipRootContext(null);

const props = defineProps<{
  valueMicrogons?: bigint;
  capacityMicrogons?: bigint;
  overflowMicrogons?: bigint;
}>();

const emit = defineEmits<{ overflowClick: [] }>();

const percent = computed(() => {
  const { valueMicrogons, capacityMicrogons } = props;
  if (valueMicrogons === undefined || capacityMicrogons === undefined) return BigNumber(0);
  if (capacityMicrogons === 0n) return BigNumber(props.overflowMicrogons ? 100 : 0);
  return BigNumber(valueMicrogons).div(capacityMicrogons).times(100);
});

const overflow = computed(() => {
  if (props.overflowMicrogons !== undefined) return props.overflowMicrogons;
  return percent.value.gt(100) ? props.valueMicrogons! - props.capacityMicrogons! : 0n;
});

function resumeParentTooltip({ relatedTarget }: PointerEvent) {
  if (relatedTarget instanceof Node && parentTooltip?.trigger.value?.contains(relatedTarget)) {
    parentTooltip.onTriggerEnter();
  }
}
</script>

<style scoped>
@reference "../../main.css";

.asset-fill {
  height: max(var(--asset-min-fill), var(--asset-fill));
  container: stabilization-fill / size;
}

.asset-content {
  row-gap: 5px;
  bottom: calc(100% + var(--spacing) * 3);
}

@container stabilization-fill (min-height: 6rem) {
  .asset-content {
    top: 45%;
    bottom: auto;
    transform: translateY(-50%);
  }
}

.stabilization-asset {
  --asset-min-fill: 5px;

  &.is-zero {
    --asset-min-fill: 2.5px;

    .asset-content {
      /* Move up 5px, compensating for the 2.5px reduction in fill height. */
      bottom: calc(100% + var(--spacing) * 3 + 7.5px);
    }
  }

  &:hover:not(:has(.asset-overflow:hover)) {
    @apply shadow-lg;
  }
  &::before,
  &::after {
    @apply pointer-events-none absolute;
    content: '';
    inset-inline: -1px;
  }
  &::before {
    @apply border border-b-0 border-dashed border-slate-400/70;
    top: -1px;
    bottom: calc(max(var(--asset-min-fill), var(--asset-fill)) + 3px);
  }
  &::after {
    @apply border-b-argon-600/70 border-x border-b border-solid border-slate-400/70;
    bottom: -1px;
    height: calc(max(var(--asset-min-fill), var(--asset-fill)) + 2px);
  }
}

.group:hover .stabilization-asset:not(:has(.asset-overflow:hover)) {
  &::before,
  &::after {
    @apply border-b-argon-600/70 border-argon-600/50;
  }
}
</style>
