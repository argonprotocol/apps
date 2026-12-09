export interface IChartItem {
  id: number;
  date: string;
  earningsToDateMicrogons: bigint | null;
  isFiller: boolean;
  previous: IChartItem | undefined;
  next: IChartItem | undefined;
}
