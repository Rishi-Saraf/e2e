import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect } from 'vitest';
import type { Report1Document } from '../../src/report/build.ts';
import { assertValidReport } from './report-schema.ts';
import { createProject, type FixtureProject } from './run-project.ts';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));

/** Creates the same runnable fixture project for each CLI merge scenario. */
export function useMergeProjects() {
  const projects: FixtureProject[] = [];

  afterEach(() => {
    for (const fixture of projects.splice(0)) fixture.cleanup();
  });

  function project(retain = false): FixtureProject {
    const fixture = createProject({
      'e2e.config.ts': `import { createFakeEngine, FAKE_APP } from '../../helpers/fake-engine.ts';
export default {
  targets: [{ name: 'fake', engine: createFakeEngine({ storage: true }).engine, app: FAKE_APP }],
  workers: 1, cache: 'off',
  reporters: ['markdown', { name: 'finished', onRunFinished(run) {
    console.log('finished report:', run.report.run.summary.selected);
  } }],
};`,
      'tests/shop.e2e.ts': `import { test } from 'e2e';
test.setup('sign in', { sessions: ['member'] }, async ({ app, session }) => {
  await app.open();
  if (process.env.FAIL_SETUP) throw new Error('sign in failed');
  await session.save('member');
});
test('cart', { session: 'member' }, async ({ app }) => {
  await app.open();
  if (process.env.FAIL_CART) throw new Error('cart failed');
});
test('checkout', { session: 'member' }, async ({ app }) => {
  await app.open();
  if (process.env.FAIL_CHECKOUT) throw new Error('checkout failed');
});`,
    });
    if (!retain) projects.push(fixture);
    return fixture;
  }

  return project;
}

/** Invokes the built CLI with the fixture project as its working directory. */
export function cli(fixture: FixtureProject, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: fixture.dir,
    env: { ...process.env, CI: '', E2E_TELEMETRY_DISABLED: '1', FAIL_SETUP: '', FAIL_CART: '', FAIL_CHECKOUT: '', ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

/** Reads one published report and checks its schema. */
export function report(fixture: FixtureProject, output: string, file = 'report.json') {
  const document: unknown = JSON.parse(readFileSync(path.join(fixture.dir, output, file), 'utf8'));
  assertValidReport(document);
  return (document as Report1Document).run;
}

/** Runs one of the two fixture shards with repeated tests and trace output. */
export function shard(fixture: FixtureProject, index: number, env: NodeJS.ProcessEnv = {}) {
  return cli(fixture, ['run', '--shard', `${index}/2`, '--output', `shard-${index}`, '--repeat-each', '2', '--trace', 'on'], env);
}
