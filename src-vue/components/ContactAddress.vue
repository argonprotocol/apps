<template>
  <span :title="tooltip ?? address" class="relative inline-block max-w-full align-middle">
    <span class="block truncate font-mono">
      <template v-if="address.length > 21">{{ address.slice(0, 8) }}...{{ address.slice(-10) }}</template>
      <template v-else>{{ address }}</template>
    </span>
    <span v-if="label" class="absolute inset-y-0 right-0 flex max-w-1/2 items-center bg-white pl-1">
      <span
        aria-hidden="true"
        class="pointer-events-none absolute inset-y-0 -left-3 w-3 bg-linear-to-r from-transparent to-white"
      />
      <span
        class="min-w-0 truncate rounded-full px-2 py-0.5 font-sans text-xs leading-none font-medium"
        :class="isOwn ? 'bg-argon-button text-white' : 'bg-slate-200 text-slate-600'"
      >
        {{ label }}
      </span>
    </span>
  </span>
</template>

<script setup lang="ts">
defineProps<{ address: string; label?: string; isOwn?: boolean; tooltip?: string }>();
</script>
