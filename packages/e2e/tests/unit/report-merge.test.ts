import { describe, expect, it } from 'vitest';
import type { ReportSystemLoad } from '../../src/report/build.ts';
import { mergeShardReports } from '../../src/report/merge.ts';
import type { ShardInput } from '../../src/report/merge-input.ts';
import { reportDocument } from '../helpers/report.ts';

function shard(index: number, systemLoad?: ReportSystemLoad): ShardInput {
  return {
    directory: `shard-${index}`,
    document: reportDocument({ id: `run-${index}`, shard: { index, total: 2 }, ...(systemLoad === undefined ? {} : { systemLoad }) }),
    shard: { index, total: 2 },
    carriedInterruptions: new Set(),
  };
}

describe('mergeShardReports', () => {
  it("keeps each shard's systemLoad on its merge entry and gives the merged run none of its own", () => {
    const load: ReportSystemLoad = {
      workers: 4,
      cpus: 2,
      samples: 9,
      saturatedPercent: 78,
      peakCpuPercent: 100,
      peakEventLoopDelayMs: 30,
      peakMemoryPercent: 64,
      warning: 'runner ran near capacity (CPU 100%; saturated 78% of run), which can cause timeouts and flakes; try lowering workers (currently 4) or sharding',
    };
    const { report } = mergeShardReports([shard(2), shard(1, load)]);
    expect(report.run.merge?.shards.map((entry) => [entry.index, entry.systemLoad])).toEqual([
      [1, load],
      [2, undefined],
    ]);
    expect(report.run.merge?.shards[1]).not.toHaveProperty('systemLoad');
    expect(report.run).not.toHaveProperty('systemLoad');
  });
});
