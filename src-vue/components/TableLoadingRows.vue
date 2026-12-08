<template>
  <tbody aria-hidden="true">
    <tr v-for="row in 10" :key="row" class="h-11">
      <td v-for="column in columns" :key="column" class="border-b border-slate-200 px-2 py-2 first:pl-5 last:pr-5">
        <span class="table-skeleton relative block h-4 w-3/4 overflow-hidden rounded bg-slate-100" />
      </td>
    </tr>
  </tbody>
</template>

<script setup lang="ts">
defineProps<{ columns: number }>();
</script>

<style scoped>
.table-skeleton::after {
  position: absolute;
  inset: 0;
  content: '';
  background: linear-gradient(90deg, transparent, rgb(255 255 255 / 80%), transparent);
  animation: table-shimmer 1.5s infinite;
}

@keyframes table-shimmer {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(100%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .table-skeleton::after {
    animation: none;
  }
}
</style>
