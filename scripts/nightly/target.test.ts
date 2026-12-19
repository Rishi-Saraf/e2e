import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  findLastShippedSha,
  publishedShaFromJobs,
  selectNightlyTarget,
  type ReleaseRun,
  type RunJob,
  type SpecRun,
} from './target.ts';

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const SHA_3 = '3'.repeat(40);

const specRun = (head_sha: string, conclusion: string | null, status = 'completed', id = 1): SpecRun => ({
  id,
  head_sha,
  status,
  conclusion,
});

test('selectNightlyTarget publishes HEAD when its spec push run passed', () => {
  const decision = selectNightlyTarget({
    event: 'schedule',
    commits: [SHA_3, SHA_2, SHA_1],
    specRuns: [specRun(SHA_3, 'success'), specRun(SHA_2, 'success')],
    lastShippedSha: SHA_1,
  });
  assert.equal(decision.action, 'publish');
  assert.equal(decision.sha, SHA_3);
});

test('selectNightlyTarget falls back to the newest passing commit when HEAD failed or is still running', () => {
  for (const headRun of [specRun(SHA_3, 'failure'), specRun(SHA_3, null, 'in_progress')]) {
    const decision = selectNightlyTarget({
      event: 'schedule',
      commits: [SHA_3, SHA_2, SHA_1],
      specRuns: [headRun, specRun(SHA_2, 'success'), specRun(SHA_1, 'success')],
      lastShippedSha: SHA_1,
    });
    assert.equal(decision.action, 'publish');
    assert.equal(decision.sha, SHA_2);
  }
});

test('selectNightlyTarget uses only the newest spec run for each commit', () => {
  const decision = selectNightlyTarget({
    event: 'schedule',
    commits: [SHA_2, SHA_1],
    specRuns: [specRun(SHA_2, 'failure', 'completed', 2), specRun(SHA_2, 'success', 'completed', 1), specRun(SHA_1, 'success', 'completed', 0)],
    lastShippedSha: undefined,
  });
  assert.equal(decision.action, 'publish');
  assert.equal(decision.sha, SHA_1);
});

test('selectNightlyTarget skips a scheduled run when HEAD was already shipped, but still publishes on manual dispatch', () => {
  const scheduled = selectNightlyTarget({
    event: 'schedule',
    commits: [SHA_2, SHA_1],
    specRuns: [specRun(SHA_2, 'success')],
    lastShippedSha: SHA_2,
  });
  assert.equal(scheduled.action, 'skip');

  const dispatched = selectNightlyTarget({
    event: 'workflow_dispatch',
    commits: [SHA_2, SHA_1],
    specRuns: [specRun(SHA_2, 'success')],
    lastShippedSha: SHA_2,
  });
  assert.equal(dispatched.action, 'publish');
  assert.equal(dispatched.sha, SHA_2);
});

test('selectNightlyTarget fails a scheduled run instead of re-shipping lastShippedSha when every newer commit failed', () => {
  const decision = selectNightlyTarget({
    event: 'schedule',
    commits: [SHA_3, SHA_2, SHA_1],
    specRuns: [specRun(SHA_3, 'failure'), specRun(SHA_2, 'success')],
    lastShippedSha: SHA_2,
  });
  assert.equal(decision.action, 'fail');
});

test('publishedShaFromJobs reads the shipped SHA from the nightly publish step and ignores skipped runs', () => {
  const skipped: RunJob[] = [{ name: 'nightly', conclusion: 'skipped', steps: [] }];
  assert.equal(publishedShaFromJobs(skipped, SHA_3), undefined);

  const published: RunJob[] = [
    {
      name: 'nightly',
      conclusion: 'success',
      steps: [{ name: `Publish ${SHA_2} to the nightly tag`, conclusion: 'success' }],
    },
  ];
  assert.equal(publishedShaFromJobs(published, SHA_3), SHA_2);

  // Legacy runs before the step name included the SHA fall back to head_sha.
  const legacy: RunJob[] = [
    { name: 'nightly', conclusion: 'success', steps: [{ name: 'Publish to the nightly tag', conclusion: 'success' }] },
  ];
  assert.equal(publishedShaFromJobs(legacy, SHA_3), SHA_3);
});

test('findLastShippedSha paginates past skipped runs and prefers the latest updated_at publication', async () => {
  const scheduledPages: Record<number, ReleaseRun[]> = {
    1: [
      { id: 10, event: 'schedule', head_sha: SHA_3, created_at: '2026-12-18T03:00:00Z', updated_at: '2026-12-18T03:01:00Z' },
      { id: 9, event: 'schedule', head_sha: SHA_3, created_at: '2026-12-17T03:00:00Z', updated_at: '2026-12-17T03:01:00Z' },
    ],
    2: [
      // Created earlier than run 20, but retried and published later.
      { id: 8, event: 'schedule', head_sha: SHA_3, created_at: '2026-12-14T03:00:00Z', updated_at: '2026-12-16T12:00:00Z' },
    ],
  };
  const dispatchedPages: Record<number, ReleaseRun[]> = {
    1: [
      { id: 20, event: 'workflow_dispatch', head_sha: SHA_1, created_at: '2026-12-15T10:00:00Z', updated_at: '2026-12-15T10:05:00Z' },
    ],
  };
  const jobsByRun: Record<number, RunJob[]> = {
    10: [{ name: 'nightly', conclusion: 'skipped', steps: [] }],
    9: [{ name: 'nightly', conclusion: 'skipped', steps: [] }],
    8: [{ name: 'nightly', conclusion: 'success', steps: [{ name: `Publish ${SHA_2} to the nightly tag`, conclusion: 'success' }] }],
    20: [{ name: 'nightly', conclusion: 'success', steps: [{ name: `Publish ${SHA_1} to the nightly tag`, conclusion: 'success' }] }],
  };

  const sha = await findLastShippedSha(
    async (event, page) => (event === 'schedule' ? scheduledPages[page] : dispatchedPages[page]) ?? [],
    async (runId) => jobsByRun[runId] ?? [],
    2,
  );
  assert.equal(sha, SHA_2);
});

test('release.yml guards nightly runs to main and records the resolved SHA in the publish step name', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /if: \$\{\{ github\.event_name != 'push' && github\.ref != 'refs\/heads\/main' \}\}/);
  assert.match(workflow, /name: Publish \$\{\{ needs\.nightly-due\.outputs\.sha \}\} to the nightly tag/);
});
