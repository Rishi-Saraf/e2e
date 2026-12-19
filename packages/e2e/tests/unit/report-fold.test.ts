import { describe, expect, it } from 'vitest';
import type { ReportSystemLoad } from '../../src/report/build.ts';
import { foldLastRun } from '../../src/report/fold.ts';
import { reportAttempt, reportDocument, reportError, reportResult } from '../helpers/report.ts';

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

describe('foldLastRun status', () => {
  const budget = reportError({ code: 'STEP_BUDGET_EXHAUSTED', message: 'no model calls left' });
  const blocked = reportResult({
    id: 'b',
    testId: 'b',
    status: 'failed',
    attempts: [reportAttempt({ status: 'failed', error: budget })],
  });

  it.each([
    { error: reportError({ code: 'ASSERTION_FAILED' }), expected: 'failed' },
    { error: budget, expected: 'blocked' },
  ] as const)('folds a blocked rerun with a carried $error.code as $expected', ({ error, expected }) => {
    const carried = reportResult({
      id: 'a',
      testId: 'a',
      status: 'failed',
      attempts: [reportAttempt({ status: 'failed', error })],
    });
    const retried = reportResult({ id: 'b', testId: 'b', status: 'failed', attempts: [reportAttempt({ status: 'failed', error: reportError() })] });
    const previous = reportDocument({ status: 'failed', exitCode: 1, results: [carried, retried] });
    const rerun = reportDocument({
      id: 'run-2',
      status: 'blocked',
      exitCode: 1,
      results: [
        reportResult({ id: 'a', testId: 'a', selected: false, status: 'skipped', skip: { cause: 'filtered', reason: 'not selected' }, attempts: [] }),
        blocked,
      ],
      carried: { results: [carried], serialGroups: [], errors: [] },
    });
    expect(foldLastRun(rerun, previous).run).toMatchObject({ status: expected, exitCode: 1, summary: { failed: 2 } });
  });

  it('fails a budget-blocked rerun that filters out a test skipped by --max-failures', () => {
    const failed = reportResult({ id: 'b', testId: 'b', status: 'failed', attempts: [reportAttempt({ status: 'failed', error: reportError() })] });
    const skipped = reportResult({
      id: 'a',
      testId: 'a',
      status: 'skipped',
      skip: { cause: 'failure-limit', reason: 'run stopped after 1 failure (--max-failures 1)' },
      attempts: [],
    });
    const previous = reportDocument({ status: 'failed', exitCode: 1, results: [failed, skipped] });
    const rerun = reportDocument({
      id: 'run-2',
      status: 'blocked',
      exitCode: 1,
      results: [blocked, { ...skipped, selected: false, skip: { cause: 'filtered', reason: 'not selected' } }],
      carried: { results: [skipped], serialGroups: [], errors: [] },
    });
    expect(foldLastRun(rerun, previous).run).toMatchObject({ status: 'failed', exitCode: 1, summary: { failed: 1, skipped: 1 } });
  });

  it('fails a blocked rerun with a carried suite hook error', () => {
    const error = reportError({ phase: 'afterAll' });
    const previous = reportDocument({ status: 'failed', exitCode: 1, results: [blocked], errors: [error] });
    const rerun = reportDocument({
      id: 'run-2',
      status: 'blocked',
      exitCode: 1,
      results: [blocked],
      carried: { results: [], serialGroups: [], errors: [error] },
    });
    expect(foldLastRun(rerun, previous).run).toMatchObject({ status: 'failed', exitCode: 1, errors: [error] });
  });

  it('keeps a blocked rerun blocked when only a test it ran itself exhausted its step budget', () => {
    const previous = reportDocument({ id: 'run-1', status: 'blocked', exitCode: 1, results: [blocked] });
    const rerun = reportDocument({ id: 'run-2', status: 'blocked', exitCode: 1, results: [blocked] });
    expect(foldLastRun(rerun, previous).run.status).toBe('blocked');
  });
});
