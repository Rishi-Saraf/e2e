import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import type { Report1Document } from '../../src/report/build.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { cli, report, shard, useMergeProjects } from '../helpers/merge-projects.ts';
import type { FixtureProject } from '../helpers/run-project.ts';

const project = useMergeProjects();

let seed: FixtureProject | undefined;

afterAll(() => seed?.cleanup());

/** Gives each merge-only case its own writable copies of passing shard reports and artifacts. */
function projectWithShards(): FixtureProject {
  if (seed === undefined) {
    seed = project(true);
    expect(shard(seed, 1).status).toBe(0);
    expect(shard(seed, 2).status).toBe(0);
  }
  const fixture = project();
  for (const name of ['shard-1', 'shard-2']) {
    cpSync(path.join(seed.dir, name), path.join(fixture.dir, name), { recursive: true });
  }
  return fixture;
}

it('refuses a live-only reporter and refuses artifacts that resolve outside a shard', () => {
  const fixture = projectWithShards();
  writeFileSync(path.join(fixture.dir, 'live.config.mjs'), 'export default { reporters: [{ name: "live", onEvent() {} }] };');
  const args = ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged'];
  const live = cli(fixture, [...args, '--config', 'live.config.mjs']);
  expect(live.status).toBe(2);
  expect(live.stderr).toContain('reporter "live" needs live events');
  const run = report(fixture, 'shard-1');
  const attempt = run.results.find((row) => row.selected)!.attempts[0]!;
  const outside = path.join(fixture.dir, 'e2e.config.ts');
  const content = readFileSync(outside);
  attempt.artifacts = [...attempt.artifacts, {
    id: 'external', kind: 'log', mediaType: 'text/plain', redaction: 'complete',
    producer: { kind: 'attempt' }, path: 'external.log',
    size: content.length, sha256: createHash('sha256').update(content).digest('hex'),
  }];
  const directory = path.join(fixture.dir, 'shard-1');
  symlinkSync(outside, path.join(directory, 'results', 'external.log'));
  writeFileSync(path.join(directory, 'report.json'), JSON.stringify({ schemaVersion: 'report-1', run }));
  const malformedArtifact = cli(fixture, args);
  expect(malformedArtifact.status).toBe(2);
  expect(malformedArtifact.stderr).toContain('must be a file inside its results directory');
  expect(existsSync(path.join(fixture.dir, 'merged'))).toBe(false);
  expect(readdirSync(fixture.dir).some((entry) => entry.startsWith('.e2e-merge-'))).toBe(false);
}, 60_000);

it('redacts a merge config secret in config output and reporter errors', () => {
  const fixture = projectWithShards();
  const value = 'fake-merge-secret-89617+case';
  mkdirSync(path.join(fixture.dir, 'ci'));
  writeFileSync(path.join(fixture.dir, 'ci/publish.config.mjs'), `
const value = process.env.MERGE_FIXTURE_SECRET;
const login = process.env.MERGE_FIXTURE_PASSWORD;
console.log(value, login);
export default { credentials: { account: { password: login } }, secrets: { publishing: value }, reporters: [{
  name: 'publisher', onRunFinished(run) { console.log('project root:', run.projectRoot); throw new Error(value); },
}] };
`);
  const merged = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', path.join(fixture.dir, 'merged'), '--config', 'ci/publish.config.mjs'], {
    MERGE_FIXTURE_SECRET: value,
    MERGE_FIXTURE_PASSWORD: 'fixture-password-31272',
    E2E_USER_ACCOUNT_USERNAME: undefined, E2E_USER_ACCOUNT_PASSWORD: undefined,
  });
  expect(merged.status).toBe(0);
  expect((merged.stdout + merged.stderr).includes('fixture-password-31272')).toBe(false);
  expect(merged.stdout.trimEnd().split('\n')).toContain(`project root: ${fixture.dir}`);
  expect(merged.stderr.includes('reporter "publisher" failed: <secret:publishing>')).toBe(true);
  for (const representation of [value, encodeURIComponent(value), Buffer.from(value).toString('base64')]) {
    expect((merged.stdout + merged.stderr).includes(representation)).toBe(false);
    expect(readFileSync(path.join(fixture.dir, 'merged/report.json'), 'utf8').includes(representation)).toBe(false);
  }
}, 60_000);

it('rejects different pre-shard selections and invalid result identities', () => {
  const fixture = project();
  const testFile = path.join(fixture.dir, 'tests/shop.e2e.ts');
  writeFileSync(testFile, `import { test } from 'e2e';
for (const title of ['alpha', 'beta', 'gamma', 'delta']) test(title, async () => {});
`);
  expect(shard(fixture, 1).status).toBe(0);
  expect(cli(fixture, ['run', '--shard', '2/2', '--output', 'shard-2', '--repeat-each', '2', '--grep', 'alpha|beta|delta']).status).toBe(0);
  const args = ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged'];
  const incompatible = cli(fixture, args);
  expect(incompatible.status).toBe(2);
  expect(incompatible.stderr).toContain('incompatible shard selection');
  expect(shard(fixture, 2).status).toBe(0);
  const malformed = report(fixture, 'shard-2');
  malformed.results[0]!.id = 'not-a-report-result-id';
  writeFileSync(path.join(fixture.dir, 'shard-2/report.json'), JSON.stringify({ schemaVersion: 'report-1', run: malformed }));
  const invalid = cli(fixture, args);
  expect(invalid.status).toBe(2);
  expect(invalid.stderr).toContain('report-1 document');
  expect(existsSync(path.join(fixture.dir, 'merged'))).toBe(false);
}, 60_000);

it('rejects an input missing a field required by the published report schema', () => {
  const fixture = projectWithShards();
  const run = report(fixture, 'shard-2');
  const { os: _os, ...environment } = run.environment;
  writeFileSync(path.join(fixture.dir, 'shard-2/report.json'), JSON.stringify({
    schemaVersion: 'report-1',
    run: { ...run, environment },
  }));
  const merged = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged']);
  expect(merged.status).toBe(2);
  expect(merged.stderr).toMatch(/shard-2.*\/run\/environment.*required/);
  expect(existsSync(path.join(fixture.dir, 'merged'))).toBe(false);
}, 60_000);

it('rejects fresh shards with different repeat counts', () => {
  const fixture = project();
  expect(shard(fixture, 1).status).toBe(0);
  expect(cli(fixture, ['run', '--shard', '2/2', '--output', 'shard-2']).status).toBe(0);
  const merged = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged']);
  expect(merged.status).toBe(2);
  expect(merged.stderr).toContain('different repeat counts');
}, 60_000);

it('refuses a rerun that still owes tests when its folded history is missing', () => {
  const fixture = project();
  const run = ['--shard', '1/1', '--output', 'shard-1'];
  expect(cli(fixture, ['run', ...run], { FAIL_CART: '1', FAIL_CHECKOUT: '1' }).status).toBe(1);
  expect(cli(fixture, ['run', ...run, '--last-failed', '--grep', 'cart']).status).toBe(0);
  expect(report(fixture, 'shard-1').carried?.results.some((row) => row.titlePath.at(-1) === 'checkout')).toBe(true);
  rmSync(path.join(fixture.dir, 'shard-1/report-with-reruns.json'));
  const merged = cli(fixture, ['merge-reports', 'shard-1', '--output', 'merged']);
  expect(merged.status).toBe(2);
  expect(merged.stderr).toContain('requires its matching report-with-reruns.json');
  expect(existsSync(path.join(fixture.dir, 'merged'))).toBe(false);
}, 60_000);

it('rejects incompatible target environments and setup agents', () => {
  const fixture = projectWithShards();
  const run = report(fixture, 'shard-2');
  const reportPath = path.join(fixture.dir, 'shard-2/report.json');
  const write = () => writeFileSync(reportPath, JSON.stringify({ schemaVersion: 'report-1', run }));
  const args = ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged'];
  const target = run.targets[0]!;
  const original = target.environment;
  target.environment = original === 'staging' ? 'production' : 'staging';
  write();
  const environment = cli(fixture, args);
  expect(environment.status).toBe(2);
  expect(environment.stderr).toContain('different targets');
  target.environment = original;
  const setup = run.results.find((row) => row.selected && row.kind === 'setup')!;
  setup.id = '0'.repeat(64);
  setup.agent = 'different-agent';
  write();
  const agents = cli(fixture, args);
  expect(agents.status).toBe(2);
  expect(agents.stderr).toContain('incompatible setup agents');
}, 60_000);

it('ignores a stale rerun report before validating its schema', () => {
  const fixture = projectWithShards();
  const first = report(fixture, 'shard-1');
  const second = report(fixture, 'shard-2');
  const { os: _os, ...environment } = second.environment;
  const history = path.join(fixture.dir, 'shard-1/report-with-reruns.json');
  const merge = ['merge-reports', 'shard-1', 'shard-2', '--output'];
  writeFileSync(history, JSON.stringify({ schemaVersion: 'report-1', run: { ...second, environment } }));
  const stale = cli(fixture, [...merge, 'merged']);
  expect(stale.status, stale.stderr).toBe(0);
  expect(report(fixture, 'merged').summary.failed).toBe(0);

  writeFileSync(history, JSON.stringify({ schemaVersion: 'report-1', run: { ...second, id: first.id, environment } }));
  const matching = cli(fixture, [...merge, 'invalid']);
  expect(matching.status).toBe(2);
  expect(matching.stderr).toMatch(/report-with-reruns.*environment: required/);
  expect(existsSync(path.join(fixture.dir, 'invalid'))).toBe(false);
}, 60_000);

it('rejects duplicate merged result ids across different shard owners', () => {
  const fixture = projectWithShards();
  const one = report(fixture, 'shard-1');
  const two = report(fixture, 'shard-2');
  const cart = one.results.find((row) => row.selected && row.kind === 'test')!;
  const marker = two.results.find((row) => row.id === cart.id)!;
  const checkout = two.results.find((row) => row.selected && row.kind === 'test')!;
  expect(marker.skip?.otherShard).toBe(true);
  marker.id = '0'.repeat(64);
  checkout.id = cart.id;
  const document = { schemaVersion: 'report-1', run: two };
  assertValidReport(document);
  writeFileSync(path.join(fixture.dir, 'shard-2/report.json'), JSON.stringify(document));
  const merged = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged']);
  expect(merged.status).toBe(2);
  expect(merged.stderr).toContain('merged report repeats result id');
  expect(existsSync(path.join(fixture.dir, 'merged'))).toBe(false);
}, 60_000);

it('reports an interrupted result left behind by a passing shard rerun', () => {
  const fixture = projectWithShards();
  const run = report(fixture, 'shard-1');
  const cart = run.results.find((row) => row.selected && row.kind === 'test')!;
  cart.status = 'interrupted';
  cart.attempts[0]!.status = 'interrupted';
  const folded = { schemaVersion: 'report-1', run };
  assertValidReport(folded);
  writeFileSync(path.join(fixture.dir, 'shard-1/report-with-reruns.json'), JSON.stringify(folded));
  const merged = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged']);
  expect(merged.status, merged.stderr).toBe(130);
  const result = report(fixture, 'merged');
  expect(result.status).toBe('interrupted');
  expect(result.results.find((row) => row.id === cart.id)?.status).toBe('interrupted');
}, 60_000);

it('identifies missing and duplicate shards before writing any report', () => {
  const fixture = project();
  expect(shard(fixture, 1).status).toBe(0);
  const missing = cli(fixture, ['merge-reports', 'shard-1', '--output', 'merged']);
  expect(missing.status, missing.stderr).toBe(2);
  expect(missing.stderr).toContain('missing shard 2');
  const duplicate = cli(fixture, ['merge-reports', 'shard-1', 'shard-1', '--output', 'merged']);
  expect(duplicate.status).toBe(2);
  expect(duplicate.stderr).toContain('duplicate shard 1');
  expect(existsSync(path.join(fixture.dir, 'merged'))).toBe(false);
}, 60_000);

it('merges shards when one report could not record the commit and retains the known commit', () => {
  const fixture = projectWithShards();
  const first = report(fixture, 'shard-1');
  const second = report(fixture, 'shard-2');
  const { git: _firstGit, ...firstWithoutGit } = first;
  const { git: _secondGit, ...secondWithoutGit } = second;
  const commit = 'a'.repeat(40);
  const write = (index: number, run: Report1Document['run']) => {
    const document = { schemaVersion: 'report-1', run };
    assertValidReport(document);
    writeFileSync(path.join(fixture.dir, `shard-${index}/report.json`), JSON.stringify(document));
  };
  const command = ['merge-reports', 'shard-1', 'shard-2', '--output'];
  write(1, firstWithoutGit);
  write(2, { ...second, git: { commit } });
  const firstMissing = cli(fixture, [...command, 'first-missing']);
  expect(firstMissing.status, firstMissing.stderr).toBe(0);
  expect(firstMissing.stderr).toContain('shard 1 did not record a commit');
  expect(report(fixture, 'first-missing').git?.commit).toBe(commit);

  write(1, { ...first, git: { commit } });
  write(2, secondWithoutGit);
  const secondMissing = cli(fixture, [...command, 'second-missing']);
  expect(secondMissing.status, secondMissing.stderr).toBe(0);
  expect(secondMissing.stderr).toContain('shard 2 did not record a commit');
  expect(report(fixture, 'second-missing').git?.commit).toBe(commit);

  write(2, { ...second, git: { commit: 'b'.repeat(40) } });
  const incompatible = cli(fixture, [...command, 'incompatible']);
  expect(incompatible.status).toBe(2);
  expect(incompatible.stderr).toContain('shard 2 has a different commit');
}, 60_000);

it('rejects an explicitly selected live-only command-line reporter', () => {
  const fixture = project();
  expect(cli(fixture, ['run', '--shard', '1/1', '--output', 'shard-1']).status).toBe(0);
  for (const id of ['list', 'dot', 'line']) {
    const merged = cli(fixture, ['merge-reports', 'shard-1', '--output', 'merged', '--reporter', id]);
    expect(merged.status, id).toBe(2);
    expect(merged.stderr, id).toContain('expected json, junit, markdown, ctrf');
    expect(existsSync(path.join(fixture.dir, 'merged')), id).toBe(false);
  }
}, 60_000);

it('accepts on the command line every built-in that reports a finished run', () => {
  const fixture = project();
  expect(cli(fixture, ['run', '--shard', '1/1', '--output', 'shard-1']).status).toBe(0);
  const merged = cli(fixture, ['merge-reports', 'shard-1', '--output', 'merged', '--reporter', 'junit,markdown,ctrf']);
  expect(merged.status, merged.stderr).toBe(0);
  for (const file of ['junit.xml', 'summary.md', 'ctrf.json']) {
    expect(existsSync(path.join(fixture.dir, 'merged', file)), file).toBe(true);
  }
}, 60_000);

it('warns when a shard used different engine metadata', () => {
  const fixture = projectWithShards();
  const run = report(fixture, 'shard-2');
  const target = run.targets[0]!;
  target.engine.version = `${target.engine.version}-other`;
  const document = { schemaVersion: 'report-1', run };
  assertValidReport(document);
  writeFileSync(path.join(fixture.dir, 'shard-2/report.json'), JSON.stringify(document));

  const merged = cli(fixture, ['merge-reports', 'shard-1', 'shard-2', '--output', 'merged']);
  expect(merged.status, merged.stderr).toBe(0);
  expect(merged.stderr).toContain('shard 2 has different engine metadata for target "fake"');
}, 60_000);
