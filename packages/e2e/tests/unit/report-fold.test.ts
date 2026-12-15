import { describe, expect, it } from 'vitest';
import type { ReportSystemLoad } from '../../src/report/build.ts';
import { foldLastRun } from '../../src/report/fold.ts';
import { reportDocument } from '../helpers/report.ts';

const quiet: ReportSystemLoad = { workers: 2, cpus: 4, samples: 3, saturatedPercent: 0, peakCpuPercent: 30, peakEventLoopDelayMs: 5 };

function warned(warning: string): ReportSystemLoad {
  return { ...quiet, saturatedPercent: 80, peakCpuPercent: 100, warning };
}

function pass(id: string, systemLoad?: ReportSystemLoad) {
  return reportDocument({ id, ...(systemLoad === undefined ? {} : { systemLoad }) });
}

describe('foldLastRun system load', () => {
  it("keeps the first pass's warning when the rerun ran quiet", () => {
    const first = warned('first pass ran hot');
    expect(foldLastRun(pass('rerun', quiet), pass('first', first)).run.systemLoad).toEqual(first);
  });

  it("takes the rerun's warning over an earlier one", () => {
    const rerun = warned('rerun ran hot');
    expect(foldLastRun(pass('rerun', rerun), pass('first', warned('first pass ran hot'))).run.systemLoad).toEqual(rerun);
  });

  it("keeps the rerun's quiet load, or the first pass's when the rerun has none", () => {
    expect(foldLastRun(pass('rerun', quiet), pass('first', { ...quiet, samples: 9 })).run.systemLoad).toEqual(quiet);
    expect(foldLastRun(pass('rerun'), pass('first', quiet)).run.systemLoad).toEqual(quiet);
    expect(foldLastRun(pass('rerun'), pass('first')).run).not.toHaveProperty('systemLoad');
  });
});
