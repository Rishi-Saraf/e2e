import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { resultSegment } from '@e2e-dev/core/lib/run/artifacts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { cli, report, shard, useMergeProjects } from '../helpers/merge-projects.ts';

const project = useMergeProjects();

it('merges real shard runs and uses the merged report for a whole-run rerun', () => {
  const fixture = project();
  expect(shard(fixture, 1).status).toBe(0);
  expect(shard(fixture, 2, { FAIL_CHECKOUT: '1' }).status).toBe(1);
  const merged = cli(fixture, ['merge-reports', 'shard-2', 'shard-1', '--output', 'merged', '--reporter', 'junit']);
  expect(merged.status, merged.stderr).toBe(1);
  expect(merged.stdout).toContain('finished report: 5');
  expect(existsSync(path.join(fixture.dir, 'merged/junit.xml'))).toBe(true);
  if (process.platform !== 'win32') {
    expect(statSync(path.join(fixture.dir, 'merged')).mode).toBe(statSync(path.join(fixture.dir, 'shard-1')).mode);
  }
  expect(existsSync(path.join(fixture.dir, 'merged/summary.md'))).toBe(false);
  const run = report(fixture, 'merged');
  expect(run.shard).toBeUndefined();
  expect(run.summary).toMatchObject({ passed: 3, failed: 2, flaky: 0 });
  expect(run.results.filter((row) => row.kind === 'setup')).toHaveLength(1);
  const rerun = cli(fixture, ['run', '--last-failed', '--output', 'merged']);
  expect(rerun.status, rerun.stderr).toBe(0);
  expect(report(fixture, 'merged').results.filter((row) => row.selected).map((row) => row.titlePath.at(-1)).toSorted()).toEqual(['checkout', 'sign in']);
  const history = report(fixture, 'merged', 'report-with-reruns.json');
  expect(run.merge).toMatchObject({
    shards: [
      { index: 1, status: 'passed', exitCode: 0 },
      { index: 2, status: 'failed', exitCode: 1 },
    ],
  });
  expect(run.merge!.shardDurationMs).toBeGreaterThanOrEqual(0);
  expect(history.merge).toEqual(run.merge);
}, 60_000);

it('records the CI run of each shard and of the merging job, which share its run id', () => {
  const fixture = project();
  const gitlab = (job: string): NodeJS.ProcessEnv => ({ GITHUB_ACTIONS: '', GITLAB_CI: 'true', CI_PIPELINE_ID: '991', CI_JOB_NAME: job, CI_PIPELINE_URL: '', CI_MERGE_REQUEST_IID: '' });
  expect(shard(fixture, 1, gitlab('e2e 1/2')).status).toBe(0);
  expect(shard(fixture, 2, gitlab('e2e 2/2')).status).toBe(0);
  expect(report(fixture, 'shard-1').ci).toEqual({ provider: 'gitlab', runId: '991', job: 'e2e 1/2' });
  // A provider key quoted in the merging job's name stays out of the merged report.
  const key = 'gw-merge-name-key-7c1e4b';
  const merged = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged'], { ...gitlab(`merge ${key}`), AI_GATEWAY_API_KEY: key });
  expect(merged.status, merged.stderr).toBe(0);
  const run = report(fixture, 'merged');
  expect(run.ci).toEqual({ provider: 'gitlab', runId: '991', job: 'merge <secret:AI_GATEWAY_API_KEY>' });
  expect(run.merge!.shards.map((entry) => entry.ci)).toEqual([
    { provider: 'gitlab', runId: '991', job: 'e2e 1/2' },
    { provider: 'gitlab', runId: '991', job: 'e2e 2/2' },
  ]);
}, 60_000);

it('keeps both shared setup executions and links each shard’s local evidence', () => {
  const fixture = project();
  expect(shard(fixture, 1, { FAIL_SETUP: '1' }).status).toBe(1);
  expect(shard(fixture, 2).status).toBe(0);
  const artifactPath = 'shared/setup.log';
  for (const index of [1, 2]) {
    const directory = path.join(fixture.dir, `shard-${index}`);
    const run = report(fixture, `shard-${index}`);
    const setup = run.results.find((row) => row.kind === 'setup' && row.selected)!;
    const attempt = setup.attempts[0]!;
    const content = `login in shard ${index}`;
    attempt.artifacts = [...attempt.artifacts, {
      id: 'sign-in-log', kind: 'log', mediaType: 'text/plain', redaction: 'complete',
      producer: { kind: 'attempt' }, path: artifactPath,
      size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'),
    }];
    mkdirSync(path.join(directory, 'results/shared'), { recursive: true });
    writeFileSync(path.join(directory, 'results', artifactPath), content);
    if (index === 2) run.project.configDigest = 'f'.repeat(64);
    assertValidReport({ schemaVersion: 'report-1', run });
    writeFileSync(path.join(directory, 'report.json'), JSON.stringify({ schemaVersion: 'report-1', run }));
  }
  const merged = cli(fixture, ['merge-reports', 'shard-2', 'shard-1', '--output', 'merged', '--reporter', 'json']);
  expect(merged.status, merged.stderr).toBe(1);
  expect(merged.stderr).toContain('shard 2 has a different config digest');
  // Configured reporters may write, while stdout still contains just JSON.
  const run = report(fixture, 'merged');
  expect(JSON.parse(merged.stdout).run.id).toBe(run.id);
  const setups = run.results.filter((row) => row.kind === 'setup');
  expect(setups).toHaveLength(1);
  expect(setups[0]?.status).toBe('failed');
  expect(setups[0]?.attempts.map((attempt) => [attempt.shard, attempt.status])).toEqual([[1, 'failed'], [2, 'passed']]);
  const root = path.join(fixture.dir, 'merged/results');
  const trace = readFileSync(path.join(root, resultSegment(setups[0]!), 'trace.md'), 'utf8');
  for (const index of [1, 2]) {
    expect(trace).toContain(`../shard-${index}/${artifactPath}`);
    expect(trace).toContain(`\`merged/results/shard-${index}/${artifactPath}\``);
    expect(readFileSync(path.join(root, `shard-${index}`, artifactPath), 'utf8')).toBe(`login in shard ${index}`);
  }
  // Same-length replacement must still fail the artifact digest check.
  writeFileSync(path.join(fixture.dir, 'shard-1/results', artifactPath), 'login in shard 2');
  const stale = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'stale']);
  expect(stale.status).toBe(2);
  expect(stale.stderr).toContain('does not match its recorded size or digest');
  expect(existsSync(path.join(fixture.dir, 'stale'))).toBe(false);
  rmSync(path.join(fixture.dir, 'shard-1/results', artifactPath));
  const missing = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'missing']);
  expect(missing.status).toBe(2);
  expect(missing.stderr).toContain('artifact "shared/setup.log" is missing from shard 1');
  expect(existsSync(path.join(fixture.dir, 'missing'))).toBe(false);
  // A rerun plus the merged directory alone must keep the old evidence.
  expect(cli(fixture, ['run', '--last-failed', '--output', 'merged']).status).toBe(0);
  for (const index of [1, 2]) expect(existsSync(path.join(root, `shard-${index}`, artifactPath))).toBe(true);
}, 60_000);

it('prefers a shard’s folded rerun and preserves results owned by the other shard', () => {
  const fixture = project();
  expect(shard(fixture, 1).status).toBe(0);
  expect(cli(fixture, ['run', '--shard', '2/2', '--output', 'shard-2', '--repeat-each', '2'], { FAIL_CHECKOUT: '1' }).status).toBe(1);
  const failedResult = report(fixture, 'shard-2').results.find((row) => row.selected && row.titlePath.at(-1) === 'checkout')!;
  const inputTrace = path.join(fixture.dir, 'shard-2/results', resultSegment(failedResult), 'trace.md');
  expect(existsSync(inputTrace)).toBe(true);
  expect(cli(fixture, ['run', '--last-failed', '--output', 'shard-2']).status).toBe(0);
  expect(existsSync(inputTrace)).toBe(false);
  const merged = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged']);
  expect(merged.status, merged.stderr).toBe(0);
  const run = report(fixture, 'merged');
  expect(run.results.filter((row) => row.selected && row.kind === 'test').map((row) => [
    row.titlePath.at(-1), row.repeat, row.status, row.attempts.length,
  ])).toEqual([['cart', 0, 'passed', 1], ['cart', 1, 'passed', 1], ['checkout', 0, 'flaky', 3]]);
  const checkout = run.results.find((row) => row.titlePath.at(-1) === 'checkout')!;
  const trace = path.join(fixture.dir, 'merged/results', resultSegment(checkout), 'trace.md');
  expect(existsSync(trace)).toBe(true);
  expect(readFileSync(trace, 'utf8')).toContain('checkout failed');
}, 60_000);

it('keeps serial group results and shard failure limits in the final verdict', () => {
  const fixture = project();
  writeFileSync(path.join(fixture.dir, 'tests/shop.e2e.ts'), `import { test } from 'e2e';
test.describe('order', { serial: true }, () => {
  test('alpha', async () => { if (process.env.FAIL_CHECKOUT) throw new Error('alpha failed'); });
  test('beta', async () => {});
});
test('gamma', async () => {});
test('delta', async () => {});
`);
  for (const index of [1, 2]) {
    const result = cli(fixture, ['run', '--shard', `${index}/2`, '--max-failures', '1', '--output', `shard-${index}`], index === 1 ? { FAIL_CHECKOUT: '1' } : {});
    expect(result.status).toBe(index === 1 ? 1 : 0);
  }
  const before = report(fixture, 'shard-1');
  const after = report(fixture, 'shard-2');
  const merged = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged']);
  expect(merged.status, merged.stderr).toBe(1);
  const run = report(fixture, 'merged');
  expect(run.results.map((row) => [row.titlePath.at(-1), row.status, row.skip?.cause])).toEqual([
    ['alpha', 'failed', undefined],
    ['beta', 'skipped', 'serial-predecessor-failed'],
    ['gamma', 'skipped', 'failure-limit'],
    ['delta', 'passed', undefined],
  ]);
  expect(run.serialGroups).toHaveLength(1);
  expect(run.serialGroups[0]?.attempts[0]?.shard).toBe(1);
  expect(run.usage.artifactBytes).toBe(before.usage.artifactBytes + after.usage.artifactBytes);

  const duplicate = { schemaVersion: 'report-1', run: { ...before, serialGroups: [...before.serialGroups, ...before.serialGroups] } };
  assertValidReport(duplicate);
  writeFileSync(path.join(fixture.dir, 'shard-1/report.json'), JSON.stringify(duplicate));
  const invalid = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'invalid']);
  expect(invalid.status).toBe(2);
  expect(invalid.stderr).toContain('shard 1 repeats serial group id');
  expect(existsSync(path.join(fixture.dir, 'invalid'))).toBe(false);
}, 60_000);

it('keeps exit 1 when a fresh shard reaches its duration limit during a test', () => {
  const fixture = project();
  writeFileSync(path.join(fixture.dir, 'tests/shop.e2e.ts'), `import { test } from 'e2e';
test('slow', async () => { await new Promise((resolve) => setTimeout(resolve, 8000)); });
`);
  const ran = cli(fixture, ['run', '--shard', '1/1', '--output', 'shard-1', '--max-duration', '1500']);
  expect(ran.status, ran.stderr).toBe(1);
  expect(report(fixture, 'shard-1').summary.interrupted).toBe(1);
  const merged = cli(fixture, ['merge-reports', 'shard-1', '--output', 'merged']);
  expect(merged.status, merged.stderr).toBe(1);
  expect(report(fixture, 'merged')).toMatchObject({ status: 'failed', exitCode: 1 });
}, 60_000);

it('keeps exit 1 when a fresh shard stops at its failure limit while another test runs', () => {
  const fixture = project();
  writeFileSync(path.join(fixture.dir, 'tests/shop.e2e.ts'), `import { test } from 'e2e';
test('slow', async () => { await new Promise((resolve) => setTimeout(resolve, 8000)); });
`);
  writeFileSync(path.join(fixture.dir, 'tests/zz-broken.e2e.ts'), `import { test } from 'e2e';
test('broken', async () => { await new Promise((resolve) => setTimeout(resolve, 500)); throw new Error('broken'); });
`);
  const ran = cli(fixture, ['run', '--shard', '1/1', '--output', 'shard-1', '--workers', '2', '--max-failures', '1']);
  expect(ran.status, ran.stderr).toBe(1);
  expect(report(fixture, 'shard-1').summary.interrupted).toBe(1);
  const merged = cli(fixture, ['merge-reports', 'shard-1', '--output', 'merged']);
  expect(merged.status, merged.stderr).toBe(1);
  expect(report(fixture, 'merged')).toMatchObject({ status: 'failed', exitCode: 1 });
}, 60_000);

it('merges shards whose app requested a different free port each time, and rejects a different fixed port', () => {
  const fixture = project();
  const configPath = path.join(fixture.dir, 'e2e.config.ts');
  const originalConfig = readFileSync(configPath, 'utf8');
  const config = originalConfig.replace('app: FAKE_APP', `app: {
    url: 'http://127.0.0.1:0',
    command: { executable: process.execPath, args: ['server.cjs'], env: { PORT: '{port}' } },
  }`);
  writeFileSync(configPath, config);
  writeFileSync(path.join(fixture.dir, 'server.cjs'), `require('node:http')
    .createServer((_request, response) => response.end('ready'))
    .listen(Number(process.env.PORT), '127.0.0.1');`);
  expect(shard(fixture, 1).status).toBe(0);
  expect(shard(fixture, 2).status).toBe(0);
  const second = report(fixture, 'shard-2');
  const firstOrigin = report(fixture, 'shard-1').targets[0]?.baseOrigin;
  expect(second.targets[0]?.baseOrigin).not.toBe(firstOrigin);
  const merge = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged']);
  expect(merge.status, merge.stderr).toBe(0);
  expect(report(fixture, 'merged').targets[0]?.baseOrigin).toBe(firstOrigin);

  writeFileSync(configPath, originalConfig);
  expect(shard(fixture, 2).status).toBe(0);
  const mismatch = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'invalid']);
  expect(mismatch.status).toBe(2);
  expect(mismatch.stderr).toContain('different targets');
}, 60_000);
