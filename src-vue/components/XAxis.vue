<!-- prettier-ignore -->
<template>
  <div class="X-AXIS COMPONENT text-sm text-slate-400 border-t border-slate-300 select-none">
    <ul Dates class="flex flex-row justify-around pt-0.5 text-center whitespace-nowrap mb-1">
      <li v-for="month in months" :key="month" class="border-l border-slate-300" :style="{ width: `${100 / monthCount}%` }">
        {{ month }}
      </li>
    </ul>
  </div>
</template>

<script lang="ts">
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

export const startDate = dayjs.utc().subtract(11, 'month').startOf('month');
export const endDate = dayjs.utc().endOf('month');
</script>

<script setup lang="ts">
import * as Vue from 'vue';

const props = withDefaults(defineProps<{ startDate?: dayjs.Dayjs; monthCount?: number }>(), { monthCount: 12 });
const months = Vue.computed(() =>
  Array.from({ length: props.monthCount }, (_, index) =>
    (props.startDate ?? startDate).add(index, 'month').format('MMM'),
  ),
);
</script>

<style lang="scss">
.X-AXIS.COMPONENT {
  li::selection {
    color: rgb(148 163 184);
    background: white;
  }
  ul[Dates] li:first-child {
    border-left: none;
  }
}
</style>
