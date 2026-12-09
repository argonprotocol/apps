import type { Dayjs } from 'dayjs';
import type { ChartConfiguration } from 'chart.js';

export function createChartOptions({
  startDate,
  endDate,
  fillerPoints,
  chartPoints,
  fitYAxis = false,
}: {
  startDate: Dayjs;
  endDate: Dayjs;
  fillerPoints: { x: number; y: number }[];
  chartPoints: { x: number; y: number | null }[];
  fitYAxis?: boolean;
}): ChartConfiguration<'line', { x: number; y: number | null }[]> {
  return {
    type: 'line',
    data: {
      datasets: [
        {
          data: fillerPoints,
          clip: fitYAxis ? 0 : false,
          borderColor: '#F8E7FB',
          borderWidth: 5,
          pointRadius: 0,
          pointHoverRadius: 0,
          tension: 0.2,
          cubicInterpolationMode: 'monotone',
        },
        {
          data: chartPoints,
          clip: fitYAxis ? 0 : false,
          spanGaps: false,
          borderColor: '#A600D4',
          borderWidth: 4,
          pointRadius: 0,
          pointHoverRadius: 0,
          tension: 0.2,
          cubicInterpolationMode: 'monotone',
        },
      ],
    },
    options: {
      events: [],
      animation: false,
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: {
          display: false,
          type: 'time',
          time: { unit: 'day' },
          min: startDate.valueOf(),
          max: endDate.valueOf(),
        },
        y: {
          display: true,
          border: { display: false, dash: [4, 4] },
          ticks: { display: false },
          grid: {
            color: '#D1D5DB',
            lineWidth: 1,
            drawTicks: false,
            z: -1,
          },
          bounds: 'data',
          afterBuildTicks(axis) {
            axis.ticks = axis.min <= 0 && axis.max >= 0 ? [{ value: 0 }] : [];
          },
          afterDataLimits(axis) {
            if (fitYAxis) {
              let minimum = Infinity;
              let maximum = -Infinity;
              for (const point of chartPoints) {
                if (point.y === null || point.x < startDate.valueOf() || point.x > endDate.valueOf()) continue;
                minimum = Math.min(minimum, point.y);
                maximum = Math.max(maximum, point.y);
              }
              if (minimum === Infinity) {
                axis.min = -1;
                axis.max = 1;
                return;
              }
              const padding = (maximum - minimum || Math.abs(maximum) || 1) * 0.1;
              axis.min = minimum - padding;
              axis.max = maximum + padding;
              return;
            }

            let limit = 10;
            for (const point of chartPoints) {
              if (point.y === null || point.x < startDate.valueOf() || point.x > endDate.valueOf()) continue;
              while (Math.abs(point.y) > limit / 2) limit *= 2;
            }
            axis.min = -limit;
            axis.max = limit;
          },
        },
      },
      clip: false,
    },
  };
}
