import { MiningFrames } from '@argonprotocol/apps-core';
import dayjs from 'dayjs';
import type { MyVault } from './MyVault.ts';
import type { ArgonBonds } from './ArgonBonds.ts';
import type { IVaultFrameRecord } from '../interfaces/IVaultFrameRecord.ts';
import type { IChartItem } from '../interfaces/IChartItem.ts';
import { VaultFinancials } from './financials/MyVault.ts';

export class ProfitAnalysis {
  items: IChartItem[] = [];
  records: IVaultFrameRecord[] = [];

  constructor(
    private myVault: MyVault,
    private miningFrames: MiningFrames,
    private argonBonds: ArgonBonds,
    private currentFrameId = miningFrames.currentFrameId,
  ) {}

  public update() {
    const firstFrameId = Math.max(0, this.currentFrameId - 365);
    const stats = this.myVault.vaults.stats?.vaultsById[this.myVault.vaultId!] ?? this.myVault.data.stats;
    const frames = (stats?.changesByFrame ?? [])
      .filter(frame => frame.frameId < this.currentFrameId)
      .sort((a, b) => a.frameId - b.frameId);
    const framesById = new Map(frames.map(frame => [frame.frameId, frame]));
    const earnings = VaultFinancials.getFrameEarnings(this.myVault.vaultId!, frames, this.argonBonds.data);
    const openedTick = this.myVault.createdVault?.openedTick ?? stats?.openedTick ?? 0;
    const sharedStats = this.myVault.vaults.stats;
    const throughFrameId = sharedStats?.synchedToFrame ?? Math.max(0, ...frames.map(frame => frame.frameId));
    let incompleteFromFrameId = throughFrameId + 1;
    const backfill = sharedStats?.revenueBackfill;
    if (backfill && backfill.nextFrame >= backfill.throughFrame) {
      try {
        if (this.miningFrames.getTickStart(backfill.nextFrame - 1) > openedTick) {
          incompleteFromFrameId = Math.min(incompleteFromFrameId, backfill.throughFrame - 1);
        }
      } catch {
        incompleteFromFrameId = 0;
      }
    }

    let earningsToDateMicrogons: bigint | undefined =
      stats && this.argonBonds.data.isLoaded && !stats.baseline?.feeRevenue ? 0n : undefined;
    let historyIndex = 0;
    const records: IVaultFrameRecord[] = [];
    const items: IChartItem[] = [];

    for (let frameId = firstFrameId; frameId <= this.currentFrameId; frameId++) {
      let firstTick: number;
      try {
        firstTick = this.miningFrames.getTickStart(frameId);
      } catch {
        continue;
      }
      const date = dayjs.utc(MiningFrames.getTickDate(firstTick)).toISOString();
      const frameEarnings = earnings.get(frameId);
      const frameProfitPercent = frameEarnings?.returnPercent;
      while (historyIndex < frames.length && frames[historyIndex].frameId <= frameId) {
        const income = earnings.get(frames[historyIndex++].frameId)?.income;
        if (income === undefined) earningsToDateMicrogons = undefined;
        else if (earningsToDateMicrogons !== undefined) earningsToDateMicrogons += income;
      }
      if (frameId < this.currentFrameId && frameId >= incompleteFromFrameId) earningsToDateMicrogons = undefined;
      const isKnownEmptyFrame =
        Boolean(stats) &&
        frameId < this.currentFrameId &&
        frameId < incompleteFromFrameId &&
        firstTick > openedTick &&
        !framesById.has(frameId);
      const cumulative = firstTick > openedTick || frameEarnings ? earningsToDateMicrogons : undefined;
      records.push({
        id: frameId,
        date,
        firstTick,
        frameProfitPercent,
        earningsMicrogons: frameEarnings?.income ?? (isKnownEmptyFrame ? 0n : undefined),
        earningsToDateMicrogons: cumulative,
      });
      const previous = items.at(-1);
      if (previous && firstTick <= openedTick) previous.isFiller = previous.earningsToDateMicrogons === null;
      const item: IChartItem = {
        id: frameId,
        date,
        earningsToDateMicrogons: cumulative ?? null,
        isFiller: false,
        previous,
        next: undefined,
      };
      if (previous) previous.next = item;
      items.push(item);
    }

    this.records = records;
    this.items = items;
  }
}
