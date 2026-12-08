import './polyfills.ts';
import './configureFetch.ts';
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { MotionGlobalConfig } from 'motion-v';
import './lib/LogForwarding.ts';
import App from './App.vue';
import './main.css';
import { getVersion } from '@tauri-apps/api/app';
import { open as tauriOpenUrl } from '@tauri-apps/plugin-shell';

window.addEventListener('unhandledrejection', error => {
  console.error('Unhandled promise rejection:', error.reason);
});

window.addEventListener('error', error => {
  const file = error.filename ?? '<unknown>';
  const line = error.lineno ?? '?';
  const col = error.colno ?? '?';

  console.error(`[${file}:${line}:${col}] Unhandled error: ${error.message}`, error.error);
});

document.addEventListener('click', event => {
  if (event.defaultPrevented || !(event.target instanceof Element)) return;

  const anchor = event.target.closest<HTMLAnchorElement>('a[href]');
  if (!anchor || !['http:', 'https:'].includes(new URL(anchor.href).protocol)) return;

  event.preventDefault();
  void tauriOpenUrl(anchor.href);
});

const isE2E = __ARGON_DRIVER_WS__.trim().length > 0;

if (isE2E) {
  // Global animation kill-switch for deterministic automated runs.
  MotionGlobalConfig.skipAnimations = true;
  MotionGlobalConfig.instantAnimations = true;
  document.documentElement.dataset.e2eNoMotion = '1';
}

console.log(`[Bootstrap] Creating Argon Desktop Vue app`);
const app = createApp(App);
app.config.errorHandler = (error, instance, info) => {
  console.error(`[Vue] ${info}`, {
    component: instance?.$options.name ?? '<anonymous>',
    error,
  });
};
app.use(createPinia());

console.log('[Bootstrap] Mounting Vue app to #app');
try {
  app.mount('#app');
  console.log('[Bootstrap] Vue app mounted to #app');
} catch (error) {
  console.error('[Bootstrap] Vue app mount failed', error);
  throw error;
}

void getVersion().then(version => {
  console.log(`Starting Argon Desktop App v${version}`);
});

if (isE2E) {
  console.info('[E2E] Loading driver client module');
  void import('./e2e/init')
    .then(({ initE2EClient }) => {
      console.info('[E2E] Driver client module loaded');
      return initE2EClient();
    })
    .catch(error => {
      console.error('[E2E] Failed to initialize driver client', error);
    });
}
