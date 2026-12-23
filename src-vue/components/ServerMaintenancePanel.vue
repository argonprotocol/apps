<template>
  <section class="space-y-2 text-sm font-normal">
    <div v-if="!servers.isRestarting && (maintenance.error || maintenance.isStale)" role="status" class="text-gray-500">
      <p v-if="maintenance.error">{{ maintenance.error }}</p>
      <p v-else>The server report is out of date.</p>
      <div class="mt-2 flex items-center gap-4">
        <button
          @click="maintenance.refresh()"
          class="text-argon-600 cursor-pointer font-semibold hover:underline"
          type="button"
        >
          Retry Report
        </button>
        <button
          @click="emit('troubleshoot')"
          class="text-argon-600 cursor-pointer font-semibold hover:underline"
          type="button"
        >
          Troubleshoot
        </button>
      </div>
    </div>
    <dl class="maintenance-details grid gap-x-3 gap-y-1">
      <dt class="text-gray-500">
        <template v-if="maintenance.status?.support === 'ended'">Support ended</template>
        <template v-else-if="maintenance.status?.support === 'ending'">Support ends</template>
        <template v-else-if="maintenance.status?.support === 'supported'">Support until</template>
        <template v-else>Support</template>
      </dt>
      <dd>
        <template v-if="maintenance.status?.support !== 'unknown' && maintenance.status?.standardSupportEndsAt">
          {{ dayjs(maintenance.status.standardSupportEndsAt).format('MMM D, YYYY') }}
        </template>
        <template v-else>Unavailable</template>
      </dd>
      <dt class="text-gray-500">Security updates</dt>
      <dd>
        <template v-if="lastSecurityCheck">
          Last checked {{ lastSecurityCheck.fromNow() }}
          <template v-if="maintenance.updates && !maintenance.updates.unattended_upgrades_running">
            · Automatic updates disabled
          </template>
        </template>
        <template v-else-if="!maintenance.updates">Unavailable</template>
        <template v-else-if="!maintenance.updates.unattended_upgrades_running">Automatic updates disabled</template>
        <template v-else>Last check unavailable</template>
      </dd>
    </dl>
    <div
      v-if="
        servers.isRestarting ||
        maintenance.rebootRequired ||
        (config.experimental.serverMaintenance && maintenance.requiresReplacement)
      "
      role="status"
      class="space-y-2 border-t border-slate-300 pt-2"
    >
      <p v-if="servers.isRestarting">
        <template v-if="maintenance.status?.rebootRequired">Rebooting to finish installing system updates…</template>
        <template v-else>Rebooting the server…</template>
      </p>
      <p v-else-if="maintenance.rebootRequired">Reboot needed. Will reboot automatically.</p>
      <button
        v-if="config.experimental.serverMaintenance && maintenance.requiresReplacement"
        @click="emit('replace')"
        class="text-argon-600 cursor-pointer underline"
        type="button"
      >
        Replace Server
      </button>
    </div>
    <footer v-if="!servers.isRestarting" class="space-y-2 border-t border-slate-300 pt-2">
      <div role="status" class="flex items-center justify-between gap-4">
        <span v-if="isStarting || maintenance.isUpdatingSecurity" class="inline-flex items-center gap-2">
          <Spinner class="mr-0! h-3! min-h-3! w-3! min-w-3! shrink-0 border-2!" aria-hidden="true" />
          <template v-if="maintenance.securityUpdates?.state === 'installing'">Installing security updates…</template>
          <template v-else>Checking security updates…</template>
        </span>
        <button
          v-else
          @click="checkNow"
          :disabled="servers.isRestarting || servers.isRunning"
          class="text-argon-600 cursor-pointer font-semibold hover:underline disabled:cursor-not-allowed disabled:opacity-50"
          type="button"
        >
          Check and install security updates
        </button>
      </div>
      <p
        v-if="updateError || maintenance.securityUpdatesError || maintenance.securityUpdates?.error"
        role="alert"
        class="text-argon-error"
      >
        {{ updateError || maintenance.securityUpdatesError || maintenance.securityUpdates?.error }}
      </p>
      <button
        v-if="maintenance.securityUpdatesError"
        @click="maintenance.refresh()"
        class="text-argon-600 cursor-pointer font-semibold hover:underline"
        type="button"
      >
        Retry Report
      </button>
      <p v-if="maintenance.securityUpdates?.state === 'completed' && !maintenance.securityUpdates.packages.length">
        Check finished. No packages changed.
      </p>
      <details v-if="maintenance.securityUpdates?.packages.length" class="space-y-2">
        <summary class="text-argon-600 cursor-pointer">
          {{ maintenance.securityUpdates.packages.length }} package changes
        </summary>
        <ul class="max-h-60 space-y-2 overflow-auto">
          <li v-for="pkg in maintenance.securityUpdates.packages" :key="pkg.name">
            <span class="font-semibold">{{ pkg.name }}</span>
            <p class="break-all text-gray-500">{{ pkg.before ?? 'Not installed' }} → {{ pkg.after ?? 'Removed' }}</p>
          </li>
        </ul>
      </details>
    </footer>
  </section>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import Spinner from './Spinner.vue';
import { getConfig } from '../stores/config.ts';
import { getServerMaintenance, getServers } from '../stores/startup.ts';

dayjs.extend(relativeTime);

const config = getConfig();
const servers = getServers();
const maintenance = getServerMaintenance();
const emit = defineEmits<{ troubleshoot: []; replace: []; pin: [] }>();
const isStarting = Vue.ref(false);
const updateError = Vue.ref('');

const lastSecurityCheck = Vue.computed(() => {
  const reported = maintenance.lastSecurityCheck;
  if (!reported || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(reported)) return;
  return dayjs(reported);
});

async function checkNow() {
  emit('pin');
  isStarting.value = true;
  updateError.value = '';
  try {
    await servers.checkSecurityUpdates();
  } catch (error) {
    updateError.value = error instanceof Error ? error.message : 'Could not start security updates.';
  } finally {
    isStarting.value = false;
  }
}

Vue.onMounted(() => {
  if (!servers.isRestarting) void maintenance.refresh();
});
</script>

<style scoped>
.maintenance-details {
  grid-template-columns: max-content 1fr;
}
</style>
