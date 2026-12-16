import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';

dayjs.extend(utc);

const CHARTS_URL = 'https://api.blockchain.info/explorer-gateway-kt/charts';
const FEE_URL = `${CHARTS_URL}/transaction-fees`;
const TX_COUNT_URL = `${CHARTS_URL}/n-transactions`;
const PRICE_URL = `${CHARTS_URL}/market-price`;

interface IDataPoint {
  x: number;
  y: number;
}

export default class BitcoinDataFetcher {
  public static async fetchFees(startDate: string, endDate: string) {
    try {
      const [feeData, txCountData] = await Promise.all([
        fetchData(FEE_URL, startDate, endDate),
        fetchData(TX_COUNT_URL, startDate, endDate),
      ]);

      const data: { date: string; feeInBitcoins: number }[] = [];
      let lastNonZeroFee = 0;

      feeData.forEach((feeItem, index) => {
        const date = dayjs
          .utc(feeItem.x * 1000)
          .toISOString()
          .split('T')[0];
        let totalFeeBTC = feeItem.y;
        const txCount = txCountData[index].y;

        if (totalFeeBTC === 0 && lastNonZeroFee !== 0) {
          totalFeeBTC = lastNonZeroFee;
        } else if (totalFeeBTC !== 0) {
          lastNonZeroFee = totalFeeBTC;
        }

        const feePerTx = txCount > 0 ? totalFeeBTC / txCount : 0;
        data.push({
          date,
          feeInBitcoins: Number(feePerTx.toFixed(8)),
        });
      });

      return data;
    } catch (error: unknown) {
      console.error('Error fetching data:', error instanceof Error ? error.message : String(error));
      throw error; // Re-throw to ensure the process fails if there's an error
    }
  }

  public static async fetchPrices(startDate: string, endDate: string) {
    try {
      console.log('Starting Bitcoin data fetch...');
      console.log(`Date range: ${startDate} to ${endDate}`);

      const values = await fetchData(PRICE_URL, startDate, endDate);
      console.log(`Received ${values.length} data points in the requested date range`);
      const data: { millis: number; date: string; price: number }[] = [];

      // Process each data point
      values.forEach(item => {
        // Skip the first item if it has no price (y value)
        if (data.length === 0 && !item.y) return;

        // Convert Unix timestamp to Date object and format as YYYY-MM-DD
        const date = dayjs.utc(item.x * 1000);
        const dateStr = date.toISOString().split('T')[0];

        // Add formatted row to data record
        data.push({
          millis: item.x,
          date: dateStr,
          price: item.y,
        });
      });

      console.log(`Processed ${data.length} valid data points`);

      if (data.length === 0) {
        throw new Error('No valid data points found in the response');
      }

      return data;
    } catch (error) {
      console.error('Error fetching data:', error instanceof Error ? error.message : String(error));
      throw error; // Re-throw to ensure the process fails if there's an error
    }
  }
}

async function fetchData(url: string, startDate: string, endDate: string): Promise<IDataPoint[]> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timespan: 'all', sampled: false, format: 'json' }),
  });
  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }
  const data = (await response.json()) as { values: IDataPoint[] };
  if (!Array.isArray(data.values)) {
    throw new Error('Invalid response format: missing or invalid values array');
  }

  // The gateway returns the full series; preserve the caller's inclusive UTC date range.
  const start = dayjs.utc(startDate).unix();
  const end = dayjs.utc(endDate).add(1, 'day').unix();
  return data.values.filter(point => point.x >= start && point.x < end);
}
