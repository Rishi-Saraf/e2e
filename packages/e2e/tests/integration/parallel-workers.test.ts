import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import {
  resultByTitle,
  runExistingWithConfigFile,
  runProjectWithConfigFile,
  workerConfigSource,
  workerFakeConfigSource,
  type RunOutcome,
} from '../helpers/run-project.ts';

describe('parallel worker execution', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it(
    'executes file units on separate worker processes',
    async () => {
      const pidDir = mkdtempSync(path.join(tmpdir(), 'e2e-pids-'));
      const testFile = (name: string) => `import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

test('${name} runs', async ({ app }) => {
  await app.open();
  writeFileSync(path.join(${JSON.stringify(pidDir)}, '${name}-' + process.pid), 'ok');
});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/one.e2e.ts': testFile('one'), 'tests/two.e2e.ts': testFile('two') },
        { configSource: workerFakeConfigSource(2) },
      );
      expect(resultByTitle(outcome, 'one runs').status).toBe('passed');
      expect(resultByTitle(outcome, 'two runs').status).toBe('passed');
      expect(outcome.exitCode).toBe(0);

      const pids = new Set(
        readdirSync(pidDir).map((entry) => entry.slice(entry.lastIndexOf('-') + 1)),
      );
      expect(pids.size).toBe(2);
      expect(pids.has(String(process.pid))).toBe(false);

      assertValidReport(outcome.report);
      project.cleanup();
    },
    120_000,
  );

  it(
    'produces sessions in one worker and restores them in another',
    async () => {
      const setupFile = `import { test, expect } from 'e2e';

test.setup('seed storage', { sessions: ['seeded'] }, async ({ screen, session }) => {
  await screen.navigate('/storage');
  await screen.getByRole('button', { name: 'Save marker' }).tap();
  await expect(screen.getByRole('status', { name: 'Marker' })).toHaveText('saved');
  await session.save('seeded');
});
`;
      const consumerFile = `import { test, expect } from 'e2e';

test('starts with the seeded state', { session: 'seeded' }, async ({ screen }) => {
  await screen.navigate('/storage');
  await expect(screen.getByRole('status', { name: 'Marker' })).toHaveText('saved');
});

test('without a session starts clean', async ({ screen }) => {
  await screen.navigate('/storage');
  await expect(screen.getByRole('status', { name: 'Marker' })).toHaveText('empty');
});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/auth.setup.e2e.ts': setupFile, 'tests/consumer.e2e.ts': consumerFile },
        { appUrl: app.url, configSource: workerConfigSource(2) },
      );
      expect(resultByTitle(outcome, 'seed storage').status).toBe('passed');
      expect(resultByTitle(outcome, 'starts with the seeded state').status).toBe('passed');
      expect(resultByTitle(outcome, 'without a session starts clean').status).toBe('passed');
      expect(outcome.exitCode).toBe(0);
      const sessionsRoot = path.join(project.dir, '.e2e', 'sessions');
      if (existsSync(sessionsRoot)) expect(readdirSync(sessionsRoot)).toEqual([]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'gates dependents across workers when their setup fails',
    async () => {
      const setupFile = `import { test } from 'e2e';

test.setup('failing setup', { sessions: ['broken'] }, async ({ app }) => {
  await app.open();
  throw new Error('cannot authenticate');
});
`;
      const dependentFile = `import { test } from 'e2e';

test('depends on broken', { session: 'broken' }, async ({ app }) => {
  await app.open();
});
`;
      const unrelatedFile = `import { test } from 'e2e';

test('unrelated still runs', async ({ app }) => {
  await app.open();
});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        {
          'tests/auth.setup.e2e.ts': setupFile,
          'tests/dependent.e2e.ts': dependentFile,
          'tests/unrelated.e2e.ts': unrelatedFile,
        },
        { configSource: workerFakeConfigSource(2) },
      );
      const dependent = resultByTitle(outcome, 'depends on broken');
      expect(dependent.status).toBe('skipped');
      expect(dependent.skip?.cause).toBe('setup-failed');
      expect(resultByTitle(outcome, 'unrelated still runs').status).toBe('passed');
      expect(outcome.exitCode).toBe(1);
      project.cleanup();
    },
    120_000,
  );

  it(
    'runs serial groups as one unit on one worker',
    async () => {
      const serialFile = `import { test } from 'e2e';

test.describe('wizard', { serial: true }, () => {
  let shared = 0;

  test('step 1', async ({ app, screen }) => {
    await app.open();
    shared += 1;
    await screen.getByRole('button', { name: 'Submit' }).tap();
  });

  test('step 2 shares state', async ({ screen }) => {
    if (shared !== 1) throw new Error('module state was not preserved: ' + shared);
    await screen.getByRole('button', { name: 'Submit' }).tap();
  });
});
`;
      const otherFile = `import { test } from 'e2e';

test('parallel neighbor', async ({ app }) => {
  await app.open();
});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/wizard.e2e.ts': serialFile, 'tests/other.e2e.ts': otherFile },
        { configSource: workerFakeConfigSource(2) },
      );
      expect(resultByTitle(outcome, 'step 1').status).toBe('passed');
      expect(resultByTitle(outcome, 'step 2 shares state').status).toBe('passed');
      expect(resultByTitle(outcome, 'parallel neighbor').status).toBe('passed');
      expect(outcome.exitCode).toBe(0);

      assertValidReport(outcome.report);
      const run = outcome.report['run'] as unknown as Record<string, unknown>;
      const groups = run['serialGroups'] as Record<string, unknown>[];
      expect(groups).toHaveLength(1);
      expect(groups[0]!['status']).toBe('passed');
      project.cleanup();
    },
    120_000,
  );

  it(
    'runs two serial groups each on one worker in order beside a parallel neighbor',
    async () => {
      const pidDir = mkdtempSync(path.join(tmpdir(), 'e2e-two-groups-'));
      const groupFile = (group: string, other: string) => `import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

test.describe('${group}', { serial: true }, () => {
  let shared = 0;

  test('${group} first', async ({ app }) => {
    await app.open();
    shared += 1;
    writeFileSync(path.join(${JSON.stringify(pidDir)}, '${group}-first-' + process.pid), 'ok');
    // Each group starts only while the other also runs: a scheduler that queues the groups one after the other deadlocks here instead of passing.
    writeFileSync(path.join(${JSON.stringify(pidDir)}, 'started-${group}'), 'ok');
    const otherStarted = path.join(${JSON.stringify(pidDir)}, 'started-${other}');
    const deadline = Date.now() + 10_000;
    while (!existsSync(otherStarted)) {
      if (Date.now() > deadline) throw new Error('${group} waited 10s for ${other} to start; the two serial groups never ran at the same time');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  });

  test('${group} second shares state', async ({ app }) => {
    if (shared !== 1) throw new Error('${group} module state was not preserved: ' + shared);
    await app.open();
    writeFileSync(path.join(${JSON.stringify(pidDir)}, '${group}-second-' + process.pid), 'ok');
  });
});
`;
      const neighborFile = `import { test } from 'e2e';

test('parallel neighbor', async ({ app }) => {
  await app.open();
});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/alpha.e2e.ts': groupFile('alpha', 'beta'), 'tests/beta.e2e.ts': groupFile('beta', 'alpha'), 'tests/other.e2e.ts': neighborFile },
        { configSource: workerFakeConfigSource(2) },
      );
      for (const title of ['alpha first', 'alpha second shares state', 'beta first', 'beta second shares state', 'parallel neighbor']) {
        expect(resultByTitle(outcome, title).status, title).toBe('passed');
      }
      expect(outcome.exitCode).toBe(0);

      assertValidReport(outcome.report);
      const run = outcome.report['run'] as unknown as Record<string, unknown>;
      const groups = run['serialGroups'] as Record<string, unknown>[];
      expect(groups).toHaveLength(2);
      expect(groups.map((group) => group['status'])).toEqual(['passed', 'passed']);

      // Each group's two steps ran on one worker, in order: the module counter above only holds when they did, and the pid files say which. The started markers above are what proves the two groups overlapped in time.
      const written = readdirSync(pidDir);
      for (const group of ['alpha', 'beta']) {
        const pids = new Set(written.filter((entry) => entry.startsWith(`${group}-`)).map((entry) => entry.slice(entry.lastIndexOf('-') + 1)));
        expect(pids.size, `${group} ran on ${pids.size} workers`).toBe(1);
      }
      rmSync(pidDir, { recursive: true, force: true });
      project.cleanup();
    },
    120_000,
  );

  it(
    'reports a worker crash as infrastructure failure and finishes the run',
    async () => {
      const crashFile = `import { test } from 'e2e';

test('crashes the worker', async ({ app }) => {
  await app.open();
  process.exit(7);
});

test('never reached in this file', async ({ app }) => {
  await app.open();
});
`;
      const survivorFile = `import { test } from 'e2e';

test('survivor passes', async ({ app }) => {
  await app.open();
});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/crash.e2e.ts': crashFile, 'tests/survivor.e2e.ts': survivorFile },
        { configSource: workerFakeConfigSource(2) },
      );
      const crashed = resultByTitle(outcome, 'crashes the worker');
      expect(crashed.status).toBe('failed');
      expect(crashed.attempts[0]?.error?.code).toBe('WORKER_CRASH');
      const unreached = resultByTitle(outcome, 'never reached in this file');
      expect(unreached.status).toBe('skipped');
      expect(unreached.skip?.cause).toBe('infrastructure-unavailable');
      expect(resultByTitle(outcome, 'survivor passes').status).toBe('passed');
      expect(outcome.exitCode).not.toBe(0);

      const run = outcome.report['run'] as unknown as Record<string, unknown>;
      const errors = run['errors'] as Record<string, unknown>[];
      expect(errors.some((error) => error['code'] === 'WORKER_EXIT')).toBe(true);
      assertValidReport(JSON.parse(readFileSync(outcome.reportPath!, 'utf8')));
      project.cleanup();
    },
    120_000,
  );

  it(
    'times out a body that never calls the harness and runs the next test of its file',
    async () => {
      const file = `import { test } from 'e2e';

test('sleeps past its timeout', { timeout: 1000 }, async ({ app }) => {
  await app.open();
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});

test('runs after the timeout', async ({ app }) => {
  await app.open();
});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/timeout.e2e.ts': file },
        { configSource: workerFakeConfigSource(1) },
      );
      const timedOut = resultByTitle(outcome, 'sleeps past its timeout');
      expect(timedOut.status).toBe('timed-out');
      expect(timedOut.attempts[0]?.error?.message).toContain('test timed out after 1000 ms');
      expect(resultByTitle(outcome, 'runs after the timeout').status).toBe('passed');
      expect(outcome.exitCode).toBe(1);
      expect(outcome.report.run.errors).toEqual([]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'interrupts workers, reports 130, and lists the file the one worker never reached',
    async () => {
      const slowFile = `import { test } from 'e2e';

test('sleeps a long time', { timeout: 8000 }, async ({ app }) => {
  await app.open();
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});
`;
      const queuedFile = `import { test } from 'e2e';

test('waits in the queue', async () => {});
`;
      const controller = new AbortController();
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/slow.e2e.ts': slowFile, 'tests/unstarted.e2e.ts': queuedFile },
        {
          configSource: workerFakeConfigSource(1),
          runOptions: {
            interruptSignal: controller.signal,
            onEvent: (event) => {
              if (event.type === 'test-started') controller.abort();
            },
          },
        },
      );
      expect(outcome.exitCode).toBe(130);
      expect(outcome.status).toBe('interrupted');
      const result = resultByTitle(outcome, 'sleeps a long time');
      // The body is a plain sleep that never calls the harness: the interrupt
      // still ends the attempt at once, well before the 8 s test timeout.
      expect(['interrupted', 'skipped']).toContain(result.status);
      const unstarted = resultByTitle(outcome, 'waits in the queue');
      expect(unstarted.status).toBe('skipped');
      expect(unstarted.skip).toEqual({ cause: 'infrastructure-unavailable', reason: 'run interrupted before execution' });
      expect(outcome.report.run.summary.discovered).toBe(2);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    120_000,
  );

  it(
    'stops at --max-failures inside the running file: the worker starts none of its tests after the limit',
    async () => {
      const file = `import { test } from 'e2e';

test('fails first', async ({ app }) => {
  await app.open();
  throw new Error('one');
});
test('would run next', async ({ app }) => {
  await app.open();
  await new Promise((resolve) => setTimeout(resolve, 1_000));
});
test('would run last', async () => {});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/limit.e2e.ts': file },
        { configSource: workerFakeConfigSource(1), runOptions: { maxFailures: 1 } },
      );
      expect(outcome.exitCode).toBe(1);
      const byDeclaration = outcome.results.toSorted((a, b) => a.test.declarationIndex - b.test.declarationIndex);
      expect(byDeclaration.map((result) => [result.test.title, result.status, result.skip?.cause, result.attempts.length])).toEqual([
        ['fails first', 'failed', undefined, 1],
        ['would run next', 'skipped', 'failure-limit', 0],
        ['would run last', 'skipped', 'failure-limit', 0],
      ]);
      expect(byDeclaration[1]!.skip?.reason).toBe('run stopped after 1 failure (--max-failures 1)');
      expect(outcome.report.run.summary).toMatchObject({ failed: 1, skipped: 2 });
      assertValidReport(outcome.report);
      project.cleanup();
    },
    120_000,
  );

  it(
    'stops at --max-failures across workers: the worker whose failure reaches the limit starts no further test',
    async () => {
      // Each file fails first, then holds its worker in a long test. The file
      // that fails later reaches the limit; its worker must wait for the
      // runner's answer instead of starting its next test on a stale count.
      // The 500 ms gap orders the two failures, so the tripping file is the
      // one whose failure ended second.
      const file = (name: string, failAfterMs: number) => `import { test } from 'e2e';

test('${name} fails', async ({ app }) => {
  await app.open();
  await new Promise((resolve) => setTimeout(resolve, ${failAfterMs}));
  throw new Error('${name}');
});
test('${name} next', async ({ app }) => {
  await app.open();
  await new Promise((resolve) => setTimeout(resolve, 2_000));
});
test('${name} last', async () => {});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/a.e2e.ts': file('a', 0), 'tests/b.e2e.ts': file('b', 500) },
        { configSource: workerFakeConfigSource(2), runOptions: { maxFailures: 2 } },
      );
      expect(outcome.exitCode).toBe(1);
      const failed = outcome.results.filter((result) => result.status === 'failed');
      expect(failed.map((result) => result.test.title).toSorted()).toEqual(['a fails', 'b fails']);
      const endOf = (result: (typeof failed)[number]): number => {
        const last = result.attempts.at(-1)!;
        return Date.parse(last.startedAt) + last.durationMs;
      };
      const tripping = failed.toSorted((a, b) => endOf(a) - endOf(b))[1]!.test.file;
      const trippingRest = outcome.results.filter((result) => result.test.file === tripping && result.status !== 'failed');
      expect(trippingRest.map((result) => [result.status, result.skip?.cause, result.attempts.length])).toEqual([
        ['skipped', 'failure-limit', 0],
        ['skipped', 'failure-limit', 0],
      ]);
      expect(outcome.results.filter((result) => result.status === 'interrupted').length).toBeLessThanOrEqual(1);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    120_000,
  );

  it(
    'below --max-failures, each worker gets the runner\'s answer to its failure and runs its next test',
    async () => {
      // Both workers fail once and wait for the runner's `continue`; a lost
      // answer would hold them forever, so both `next` tests must run.
      const file = (name: string) => `import { test } from 'e2e';

test('${name} fails', async ({ app }) => {
  await app.open();
  throw new Error('${name}');
});
test('${name} next', async ({ app }) => {
  await app.open();
});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        { 'tests/a.e2e.ts': file('a'), 'tests/b.e2e.ts': file('b') },
        { configSource: workerFakeConfigSource(2), runOptions: { maxFailures: 3 } },
      );
      expect(outcome.exitCode).toBe(1);
      expect(outcome.results.map((result) => [result.test.title, result.status]).toSorted()).toEqual([
        ['a fails', 'failed'],
        ['a next', 'passed'],
        ['b fails', 'failed'],
        ['b next', 'passed'],
      ]);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    120_000,
  );

  it(
    'reports a target whose workers cannot boot once, whatever the worker count',
    async () => {
      const testFile = (name: string) => `import { test } from 'e2e';

test('${name} never runs', async ({ app }) => {
  await app.open();
});
`;
      const { outcome, project } = await runProjectWithConfigFile(
        Object.fromEntries(['one', 'two', 'three', 'four'].map((name) => [`tests/${name}.e2e.ts`, testFile(name)])),
        {
          // Every worker resolves its own project id, so none agrees with the runner's digest.
          configSource: workerFakeConfigSource(4, "\n  projectId: 'p-' + Math.random().toString(36).slice(2),"),
        },
      );
      const run = outcome.report['run'] as unknown as Record<string, unknown>;
      const errors = run['errors'] as Record<string, unknown>[];
      expect(errors.filter((error) => error['code'] === 'WORKER_INIT_FAILED')).toHaveLength(1);
      expect(errors.some((error) => error['code'] === 'CONFIG_NOT_DETERMINISTIC')).toBe(true);
      for (const name of ['one', 'two', 'three', 'four']) {
        const result = resultByTitle(outcome, `${name} never runs`);
        expect(result.status).toBe('skipped');
        expect(result.skip?.cause).toBe('infrastructure-unavailable');
      }
      expect(outcome.exitCode).not.toBe(0);
      project.cleanup();
    },
    120_000,
  );

  it(
    'starts the file the timings history holds longest first with more than one worker, and in collection order with one',
    async () => {
      const sleeping = (title: string, ms: number) => `import { test } from 'e2e';

test('${title}', async () => {
  await new Promise((resolve) => setTimeout(resolve, ${ms}));
});
`;
      /** Like `sleeping`, but once `ORDER_BARRIER` names a directory, it waits there until `other` has started too. */
      const gated = (title: string, other: string, ms: number) => `import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

test('${title}', async () => {
  const barrier = process.env['ORDER_BARRIER'];
  if (barrier !== undefined) {
    writeFileSync(path.join(barrier, '${title}'), '');
    while (!existsSync(path.join(barrier, '${other}'))) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await new Promise((resolve) => setTimeout(resolve, ${ms}));
});
`;
      /** The titles of the tests that ran, in the order their first attempts started. */
      const startOrder = (outcome: RunOutcome) =>
        outcome.report.run.results
          .filter((result) => result.attempts.length > 0)
          .toSorted((a, b) => Date.parse(a.attempts[0]!.startedAt) - Date.parse(b.attempts[0]!.startedAt))
          .map((result) => result.titlePath.at(-1));
      const { outcome: first, project } = await runProjectWithConfigFile(
        { 'tests/alpha.e2e.ts': sleeping('alpha', 0), 'tests/beta.e2e.ts': gated('beta', 'gamma', 150), 'tests/gamma.e2e.ts': gated('gamma', 'beta', 150) },
        { configSource: workerFakeConfigSource(1) },
      );
      // No history to learn from yet.
      expect(startOrder(first)).toEqual(['alpha', 'beta', 'gamma']);

      // Two workers take beta and gamma, the files the history holds longest. Neither sleeps before both have started, so alpha waits for one of them however slowly the second worker boots.
      const barrier = mkdtempSync(path.join(tmpdir(), 'e2e-order-'));
      const parallel = await runExistingWithConfigFile(project, { runOptions: { workers: 2, env: { ...process.env, CI: '', APP_URL: undefined, ORDER_BARRIER: barrier } } });
      rmSync(barrier, { recursive: true, force: true });
      expect(parallel.exitCode).toBe(0);
      expect(startOrder(parallel).at(-1)).toBe('alpha');

      // One worker reads no timings, though the history holds them.
      const serial = await runExistingWithConfigFile(project, { runOptions: { workers: 1 } });
      expect(startOrder(serial)).toEqual(['alpha', 'beta', 'gamma']);
      project.cleanup();
    },
    120_000,
  );
});
