import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import type { Chart, LineElement } from 'chart.js';
import type { _bezierInterpolation } from 'chart.js/helpers';
import type { Ref } from 'vue';
import type { IChartItem } from '../interfaces/IChartItem.ts';

declare global {
  interface Window {
    frameSliderFixture: { chart: Chart<'line', { x: number; y: number | null }[]>; items: Ref<IChartItem[]> };
  }
}

describe('FrameSlider chart inspection', { tags: ['no-argon-network'] }, () => {
  let server: ViteDevServer;
  let browser: Browser;
  let page: Page;
  let baseUrl: string;

  beforeAll(async () => {
    server = await createServer({
      configFile: false,
      root: fileURLToPath(new URL('../../', import.meta.url)),
      cacheDir: 'node_modules/.vite-frame-slider-test',
      optimizeDeps: {
        entries: [],
        include: [
          'vue',
          'chart.js',
          '@argonprotocol/mainchain',
          'chart.js/helpers',
          'dayjs',
          'dayjs/plugin/utc',
          'reka-ui',
          '@heroicons/vue/24/outline',
          '@vueuse/core',
          'chartjs-adapter-dayjs-4/dist/chartjs-adapter-dayjs-4.esm',
        ],
      },
      resolve: {
        // Use the real network configuration without loading unrelated application services.
        alias: [
          {
            find: /^@argonprotocol\/apps-core$/,
            replacement: fileURLToPath(new URL('../../core/src/NetworkConfig.ts', import.meta.url)),
          },
        ],
      },
      plugins: [
        vue(),
        tailwindcss(),
        {
          name: 'frame-slider-test-fixture',
          resolveId: id => (id === '/frame-slider-test.ts' ? '\0frame-slider-test' : undefined),
          load(id) {
            if (id !== '\0frame-slider-test') return;
            return `
              import { createApp, h, nextTick, ref } from 'vue';
              import { Chart } from 'chart.js';
              import FrameSlider from '/src-vue/components/FrameSlider.vue';
              import { startDate } from '/src-vue/components/XAxis.vue';
              import '/src-vue/main.css';

              const items = ref([0, 0, 160, 160, 0].map((earned, index) => ({
                id: 100 + index,
                date: startDate.add(30 + index * 60, 'day').toISOString(),
                earningsToDateMicrogons: BigInt(earned) * 1_000_000n,
                isFiller: false,
                previous: undefined,
                next: undefined,
              })));
              for (const [index, item] of items.value.entries()) {
                item.previous = items.value[index - 1];
                item.next = items.value[index + 1];
              }
              const fitYAxis = new URLSearchParams(window.location.search).has('fitYAxis');
              createApp({
                render: () => h(FrameSlider, { chartItems: items.value, navigationDisabled: true, fitYAxis }, {
                  tooltip: ({ item }) => h('p', 'Day ' + item.id),
                }),
              }).mount('#fixture');
              await nextTick();
              window.frameSliderFixture = { items, chart: Chart.getChart(document.querySelector('canvas')) };
            `;
          },
          configureServer(instance) {
            instance.middlewares.use((request, response, next) => {
              if (request.url?.split('?')[0] !== '/') return next();
              response.setHeader('Content-Type', 'text/html');
              response.end(`<!doctype html><html><body>
                <div id="fixture" style="position:absolute;left:40px;top:450px;width:1000px;height:240px"></div>
                <script type="module" src="/frame-slider-test.ts"></script>
              </body></html>`);
            });
          },
        },
      ],
      server: { host: '127.0.0.1', port: 0 },
    });
    await server.listen();
    baseUrl = server.resolvedUrls!.local[0];
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    page.setDefaultTimeout(5_000);
    await page.goto(baseUrl, { timeout: 30_000 });
    await page.waitForFunction(() => window.frameSliderFixture?.chart?.getDatasetMeta(1).data.length === 5);
  });

  afterEach(async () => {
    await page?.close();
  });

  it('centers zero and grows a ten-ARGN range in doubling steps with headroom', async () => {
    for (const { earned, limit } of [
      { earned: 0n, limit: 10 },
      { earned: 2_000_000n, limit: 10 },
      { earned: 5_000_000n, limit: 10 },
      { earned: 5_000_001n, limit: 20 },
      { earned: 10_000_000n, limit: 20 },
      { earned: 10_000_001n, limit: 40 },
    ]) {
      await page.evaluate(earned => {
        const { items } = window.frameSliderFixture;
        items.value = [{ ...items.value[0], earningsToDateMicrogons: earned, previous: undefined, next: undefined }];
      }, earned);
      await page.waitForFunction(
        earned => window.frameSliderFixture.chart.data.datasets[1].data[0]?.y === Number(earned) / 1_000_000,
        earned,
      );
      const rendered = await page.evaluate(() => {
        const chart = window.frameSliderFixture.chart;
        return {
          min: chart.scales.y.min,
          max: chart.scales.y.max,
          zero: chart.scales.y.getPixelForValue(0),
          top: chart.chartArea.top,
          bottom: chart.chartArea.bottom,
          point: chart.getDatasetMeta(1).data[0].y,
        };
      });
      expect(rendered.min).toBe(-limit);
      expect(rendered.max).toBe(limit);
      expect(rendered.zero).toBeCloseTo((rendered.top + rendered.bottom) / 2, 5);
      expect(rendered.point).toBeGreaterThanOrEqual(rendered.top + (rendered.bottom - rendered.top) / 4);
    }
  });

  it('plots cumulative ARGN amounts at any scale, keeps flat days level, and breaks at unknown history', async () => {
    await page.evaluate(() => {
      const { items } = window.frameSliderFixture;
      const totals = [0n, 2_500_000_000n, 2_500_000_000n, 50_000_000_000n, 50_001_000_000n];
      items.value = items.value.map((item, index) => ({ ...item, earningsToDateMicrogons: totals[index] }));
    });
    await page.waitForFunction(() => window.frameSliderFixture.chart.data.datasets[1].data[4].y === 50_001);
    const rendered = await page.evaluate(() => {
      const chart = window.frameSliderFixture.chart;
      return {
        values: chart.data.datasets[1].data.map(point => point.y),
        heights: chart.getDatasetMeta(1).data.map(point => point.y),
        maximum: chart.scales.y.max,
      };
    });
    expect(rendered.values).toEqual([0, 2_500, 2_500, 50_000, 50_001]);
    expect(rendered.maximum).toBeGreaterThan(50_001);
    expect(rendered.heights[1]).toBe(rendered.heights[2]);
    expect(rendered.heights[4]).toBeLessThan(rendered.heights[3]);

    await page.evaluate(() => {
      window.frameSliderFixture.items.value[3].earningsToDateMicrogons = null;
    });
    await page.waitForFunction(() => window.frameSliderFixture.chart.data.datasets[1].data[3].y === null);
    expect(
      await page.evaluate(() => {
        const line = window.frameSliderFixture.chart.getDatasetMeta(1).dataset as LineElement;
        return line.segments.map(segment => [segment.start, segment.end]);
      }),
    ).toEqual([
      [0, 2],
      [4, 4],
    ]);
    // No visible line crosses an unknown interval, even close to its known neighbor.
    await page.evaluate(() => {
      window.frameSliderFixture.items.value[4].earningsToDateMicrogons = 2_500_000_000n;
    });
    await page.waitForFunction(() => window.frameSliderFixture.chart.data.datasets[1].data[4].y === 2_500);
    const gap = await page.evaluate(() => {
      const chart = window.frameSliderFixture.chart;
      const points = chart.getDatasetMeta(1).data;
      const bounds = chart.canvas.getBoundingClientRect();
      return { x: bounds.left + points[2].x + (points[3].x - points[2].x) / 4, y: bounds.top + points[2].y };
    });
    await page.mouse.move(gap.x, gap.y);
    expect(await page.getByLabel('Chart frame details').count()).toBe(0);
    await page.evaluate(() => {
      window.frameSliderFixture.items.value[3].earningsToDateMicrogons = 50_000_000_000n;
    });
    await page.waitForFunction(() => window.frameSliderFixture.chart.data.datasets[1].data[3].y === 50_000);
    expect(await page.getByLabel('Latest earnings').isVisible()).toBe(true);
  });

  it('fits the Y range to known visible values without the pre-mining baseline', async () => {
    await page.goto(`${baseUrl}?fitYAxis`, { timeout: 30_000 });
    await page.waitForFunction(() => window.frameSliderFixture?.chart?.getDatasetMeta(1).data.length === 5);

    for (const { values, min, max } of [
      { values: [0, 100, 110, null, 120], min: 98, max: 122 },
      { values: [0, -2, 0, null, 8], min: -3, max: 9 },
      { values: [0, 100, 100, null, 100], min: 90, max: 110 },
      { values: [0, 0, 0, null, 0], min: -0.1, max: 0.1 },
      { values: [0, null, null, null, null], min: -1, max: 1 },
    ]) {
      await page.evaluate(values => {
        const { items, chart } = window.frameSliderFixture;
        items.value = items.value.slice(0, 5).map((item, index) => ({
          ...item,
          earningsToDateMicrogons: values[index] === null ? null : BigInt(values[index] * 1_000_000),
          isFiller: index === 0,
        }));
        // A large value outside the displayed time window must not compress the visible series.
        items.value.push({
          ...items.value[4],
          id: 105,
          date: new Date(chart.scales.x.max + 86_400_000).toISOString(),
          earningsToDateMicrogons: 1_000_000_000_000n,
          isFiller: false,
          previous: undefined,
          next: undefined,
        });
      }, values);

      await expect.poll(() => page.evaluate(() => window.frameSliderFixture.chart.scales.y.min)).toBeCloseTo(min, 6);
      await expect.poll(() => page.evaluate(() => window.frameSliderFixture.chart.scales.y.max)).toBeCloseTo(max, 6);
      const rendered = await page.evaluate(() => {
        const chart = window.frameSliderFixture.chart;
        const points = chart.data.datasets[1].data.slice(1, 5).filter(point => point.y !== null);
        const heights = points.map(point => chart.scales.y.getPixelForValue(point.y!));
        return {
          filler: chart.data.datasets[1].data[0].y,
          height: chart.chartArea.bottom - chart.chartArea.top,
          spread: heights.length ? Math.max(...heights) - Math.min(...heights) : 0,
          gridLines: chart.scales.y.ticks.map(tick => tick.value),
        };
      });
      expect(rendered.filler).toBeNull();
      if (new Set(values.slice(1).filter(value => value !== null)).size > 1) {
        expect(rendered.spread / rendered.height).toBeGreaterThan(0.8);
      }
      expect(rendered.gridLines).toEqual(min <= 0 && max >= 0 ? [0] : []);
    }
  });

  it('opens only within 10px above or below the line and marks the inspected day', async () => {
    const point = await page.evaluate(() => {
      const canvas = document.querySelector('canvas')!.getBoundingClientRect();
      const point = window.frameSliderFixture.chart.getDatasetMeta(1).data[2];
      return { x: canvas.left + point.x, y: canvas.top + point.y };
    });
    const details = page.getByLabel('Chart frame details');
    const marker = page.getByLabel('Inspected day');

    await page.mouse.move(point.x, point.y + 40);
    await expect.poll(() => details.count()).toBe(0);
    for (const offset of [-10, 10]) {
      // CDP rounds native mouse coordinates to float32; dispatch exact boundary inputs as doubles.
      await page.getByLabel('Earnings history').dispatchEvent('pointermove', {
        clientX: point.x,
        clientY: point.y + offset,
        pointerType: 'mouse',
      });
      await expect.poll(() => details.isVisible()).toBe(true);
      expect(await details.innerText()).toContain('Day 102');
      const bounds = await marker.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x + bounds!.width / 2).toBeCloseTo(point.x, 1);
      expect(bounds!.y + bounds!.height / 2).toBeCloseTo(point.y, 1);
      // The marker supplements the existing full-height vertical guide.
      const guide = page.locator('[data-chart-history] > span.w-px');
      const guideBounds = await guide.boundingBox();
      expect(guideBounds!.x + guideBounds!.width / 2).toBeCloseTo(point.x + 0.5, 1);

      await page.mouse.move(point.x, point.y + Math.sign(offset) * 11);
      await expect.poll(() => details.count()).toBe(0);
      expect(await marker.count()).toBe(0);
    }
  });

  it('follows the rendered slope between days rather than the nearest day height', async () => {
    const point = await page.evaluate(() => {
      const chart = window.frameSliderFixture.chart;
      const points = chart.getDatasetMeta(1).data;
      const x = Math.round((points[1].x + points[2].x) / 2);
      const canvas = chart.canvas.getBoundingClientRect();
      const pixels = chart.ctx.getImageData(x * chart.currentDevicePixelRatio, 0, 1, chart.canvas.height).data;
      const lineRows: number[] = [];
      for (let row = 0; row < chart.canvas.height; row++) {
        const offset = row * 4;
        if (
          pixels[offset] === 166 &&
          pixels[offset + 1] === 0 &&
          pixels[offset + 2] === 212 &&
          pixels[offset + 3] > 0
        ) {
          lineRows.push(row);
        }
      }
      if (!lineRows.length) throw new Error('No rendered earnings line at the test position');
      const y = (lineRows[0] + lineRows.at(-1)!) / 2 / chart.currentDevicePixelRatio;
      return { x: canvas.left + x, y: canvas.top + y, dayY: canvas.top + points[1].y };
    });
    // Keep the curve farther from the day's point than the 10px hover tolerance.
    expect(Math.abs(point.y - point.dayY)).toBeGreaterThan(20);
    await page.mouse.move(point.x, point.y);
    await expect.poll(() => page.getByLabel('Chart frame details').isVisible()).toBe(true);
    await page.mouse.move(point.x, point.y + 15);
    await expect.poll(() => page.getByLabel('Chart frame details').count()).toBe(0);
  });

  it('allows hovering the visible marker when there is only one recorded return', async () => {
    await page.evaluate(() => {
      const { items } = window.frameSliderFixture;
      items.value = [{ ...items.value[2], previous: undefined, next: undefined }];
    });
    await page.waitForFunction(() => window.frameSliderFixture.chart.getDatasetMeta(1).data.length === 1);
    const bounds = await page.getByLabel('Latest earnings').boundingBox();
    const x = bounds!.x + bounds!.width / 2;
    const y = bounds!.y + bounds!.height / 2;
    for (const offset of [-4, 4]) {
      await page.mouse.move(x + offset, y);
      await expect.poll(() => page.getByLabel('Chart frame details').innerText()).toContain('Day 102');
      expect(await page.getByLabel('Inspected day').isVisible()).toBe(true);
    }
    await page.mouse.move(x + 6, y);
    await expect.poll(() => page.getByLabel('Chart frame details').count()).toBe(0);
  });

  it('keeps pinned details and the day marker while moving away, and supports keyboard inspection', async () => {
    await page.evaluate(() => {
      const { items } = window.frameSliderFixture;
      const start = Date.parse(items.value[0].date);
      for (const [index, item] of items.value.entries()) {
        item.date = new Date(start + index * 86_400_000).toISOString();
      }
    });
    await page.waitForFunction(() => {
      const points = window.frameSliderFixture.chart.getDatasetMeta(1).data;
      return points[2].x - points[1].x < 4;
    });
    const point = await page.evaluate(() => {
      const canvas = document.querySelector('canvas')!.getBoundingClientRect();
      const points = window.frameSliderFixture.chart.getDatasetMeta(1).data;
      const a: Parameters<typeof _bezierInterpolation>[0] = points[1];
      const b: Parameters<typeof _bezierInterpolation>[0] = points[2];
      // A true cubic midpoint on a steep daily segment; clicking must preserve this preview.
      return {
        x: canvas.left + (a.x + 3 * a.cp2x! + 3 * b.cp1x! + b.x) / 8,
        y: canvas.top + (a.y + 3 * a.cp2y! + 3 * b.cp1y! + b.y) / 8,
      };
    });
    const details = page.getByLabel('Chart frame details');
    await page.mouse.move(point.x, point.y);
    await expect.poll(() => details.isVisible()).toBe(true);
    const day = await details.getByText(/^Day /).innerText();
    await page.mouse.click(point.x, point.y);
    await page.mouse.move(point.x, point.y + 60);
    await expect.poll(() => details.isVisible()).toBe(true);
    expect(await details.getByText(/^Day /).innerText()).toBe(day);
    await page.getByRole('button', { name: 'Next frame' }).click();
    await expect.poll(() => details.innerText()).toContain(`Day ${Number(day.slice(4)) + 1}`);
    await page.getByRole('button', { name: 'Close chart details' }).click();
    await expect.poll(() => details.count()).toBe(0);
    await page.locator('[data-chart-history]').focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => details.innerText()).toContain('Day 104');
    expect(await page.getByLabel('Inspected day').isVisible()).toBe(true);
  });
});
