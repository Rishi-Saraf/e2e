import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { createProject, type FixtureProject } from '../helpers/run-project.ts';

const projects: FixtureProject[] = [];

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
});

/**
 * A host process of its own: vitest's handlers would see the stray errors
 * first, and the point is what an in-process run does to a host that has
 * none. It runs the fixture through a `rawConfig` on a noop engine whose
 * worker's dispose is `workerDispose`, and prints what came back and which
 * process listeners it left behind.
 */
const hostScript = (workerDispose: string) => `import { defineEngine } from 'e2e/engine';
const { run } = await import(new URL('../../../dist/run/runner.js', import.meta.url).href);
const listeners = () => [process.listenerCount('unhandledRejection'), process.listenerCount('uncaughtException')];
const before = listeners();
const engine = defineEngine({
  name: 'noop', version: '1', platform: 'test',
  start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: ${workerDispose} }),
});
const outcome = await run({
  cwd: process.cwd(),
  rawConfig: { targets: [{ name: 'headless', engine }] },
  env: { ...process.env, CI: '' },
  quiet: true,
});
console.log(JSON.stringify({
  results: Object.fromEntries(outcome.results.map((r) => [r.test.title, [r.status, r.attempts[0]?.error?.code ?? r.skip?.cause, r.attempts[0]?.error?.message]])),
  exitCode: outcome.exitCode,
  runErrors: outcome.report.run.errors.map((e) => [e.code, e.message]),
  listeners: { before, after: listeners() },
}));
`;

/** Runs `tests` in-process inside a fresh host process. */
function runInHost(tests: Readonly<Record<string, string>>, workerDispose = 'async () => undefined') {
  const project = createProject({ ...tests, 'host.mjs': hostScript(workerDispose) });
  projects.push(project);
  const host = spawnSync(process.execPath, ['host.mjs'], {
    cwd: project.dir,
    env: { ...process.env, E2E_TELEMETRY_DISABLED: '1', NO_COLOR: '1' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(host.stderr).toBe('');
  expect(host.status).toBe(0);
  return JSON.parse(host.stdout.trim().split('\n').at(-1)!) as {
    results: Record<string, [string, string | null, string | null]>;
    exitCode: number;
    runErrors: [string, string][];
    listeners: { before: number[]; after: number[] };
  };
}

describe('an in-process run', () => {
  it('fails the test that left a rejection unhandled, as a worker process does, and leaves the host its own handlers', () => {
    const outcome = runInHost({
      'tests/stray.e2e.ts': `import { test } from 'e2e';

test('leaves a rejection behind', async () => {
  void Promise.reject(new Error('boom'));
  await new Promise((resolve) => setTimeout(resolve, 100));
});

test('runs after the rejection', async () => {});
`,
    });
    expect(outcome.results).toEqual({
      'leaves a rejection behind': ['failed', 'ERROR', 'boom'],
      'runs after the rejection': ['passed', null, null],
    });
    expect(outcome.runErrors).toEqual([]);
    expect(outcome.listeners).toEqual({ before: [0, 0], after: [0, 0] });
  });

  it('records a rejection between tests against the last test that finished', () => {
    const outcome = runInHost({
      'tests/a-leaks.e2e.ts': `import { test } from 'e2e';

test('finishes before the leak', async () => {});

test.afterAll(async () => {
  void Promise.reject(new Error('late'));
  await new Promise((resolve) => setTimeout(resolve, 100));
});
`,
      'tests/b-next.e2e.ts': `import { test } from 'e2e';

test('runs afterwards', async () => {});
`,
    });
    expect(outcome.results['finishes before the leak']?.[0]).toBe('passed');
    expect(outcome.results['runs afterwards']?.[0]).toBe('passed');
    expect(outcome.runErrors).toHaveLength(1);
    expect(outcome.runErrors[0]?.[0]).toBe('UNHANDLED_REJECTION');
    expect(outcome.runErrors[0]?.[1]).toContain('late');
  });

  it('ends the worker on an uncaught exception, as a crashed worker process, instead of crashing the host', () => {
    const outcome = runInHost({
      'tests/throws.e2e.ts': `import { test } from 'e2e';

test('throws off the stack', async () => {
  setTimeout(() => {
    throw new Error('boom-uncaught');
  });
  await new Promise((resolve) => setTimeout(resolve, 2_000));
});

test('runs after the crash', async () => {});
`,
    });
    expect(outcome.results).toEqual({
      'throws off the stack': ['failed', 'WORKER_CRASH', expect.any(String)],
      'runs after the crash': ['passed', null, null],
    });
    expect(outcome.runErrors).toEqual([['ERROR', 'boom-uncaught']]);
    expect(outcome.exitCode).toBe(3);
    expect(outcome.listeners).toEqual({ before: [0, 0], after: [0, 0] });
  });

  it('reports a failed worker fixture teardown after a fatal error', () => {
    const outcome = runInHost({
      'tests/throws.e2e.ts': `import { test as base } from 'e2e';

const test = base.extend({
  connection: [async ({}, use) => {
    await use('connected');
    throw new Error('disconnect failed');
  }, { scope: 'worker' }],
});

test('throws off the stack', async ({ connection }) => {
  setTimeout(() => { throw new Error(connection); });
  await new Promise((resolve) => setTimeout(resolve, 2_000));
});
`,
    });
    expect(outcome.runErrors).toEqual([
      ['ERROR', 'connected'],
      ['ERROR', 'disconnect failed'],
    ]);
  });

  it('keeps earlier teardown errors and engine disposal errors after a fatal', () => {
    const outcome = runInHost(
      {
        'tests/throws.e2e.ts': `import { test } from 'e2e';

test.describe('first scope', () => {
  test('passes', async () => {});
  test.afterAll(() => { throw new Error('teardown failed'); });
});
test('throws off the stack', async () => {
  setTimeout(() => {
    throw new Error('boom-uncaught');
  });
  await new Promise((resolve) => setTimeout(resolve, 2_000));
});
`,
      },
      `() => { throw new Error('dispose-failed'); }`,
    );
    expect(outcome.runErrors).toEqual([
      ['ERROR', 'boom-uncaught'],
      ['HOOK_FAILED', expect.stringContaining('teardown failed')],
      ['ENGINE_FAILURE', expect.stringContaining('dispose-failed')],
    ]);
  });

  it('ends the worker on a rejection before any test has finished in it', () => {
    const outcome = runInHost({
      'tests/early.e2e.ts': `import { test } from 'e2e';

test.beforeAll(async () => {
  void Promise.reject(new Error('early'));
  await new Promise((resolve) => setTimeout(resolve, 500));
});

test('is on its way when it surfaces', async () => {});

test('follows in the same file', async () => {});
`,
    });
    expect(outcome.results).toEqual({
      'is on its way when it surfaces': ['failed', 'WORKER_CRASH', expect.any(String)],
      'follows in the same file': ['failed', 'WORKER_CRASH', expect.any(String)],
    });
    expect(outcome.runErrors).toEqual([['ERROR', 'early'], ['ERROR', 'early']]);
    expect(outcome.exitCode).toBe(3);
  });
});
