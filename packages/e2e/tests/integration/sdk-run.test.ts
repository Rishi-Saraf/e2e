import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { RunEvent } from '../../src/index.ts';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, webTarget, workerFakeConfigSource, type FixtureProject } from '../helpers/run-project.ts';

const runnerModule = new URL('../../dist/runner.js', import.meta.url).href;
const { list, run } = (await import(runnerModule)) as typeof import('../../src/runner.ts');

describe('public run', () => {
  let app: FixtureApp;
  const projects: FixtureProject[] = [];

  beforeAll(async () => { app = await startFixtureApp(); });
  afterAll(async () => { await app.close(); });
  afterEach(() => { for (const fixture of projects.splice(0)) fixture.cleanup(); });

  /** Creates a fixture project retained until the test ends. */
  function project(files: Record<string, string>): FixtureProject {
    const created = createProject(files);
    projects.push(created);
    return created;
  }

  it('executes selected browser tests from a runtime config and streams their results', async () => {
    const fixture = project({
      'tests/home.e2e.ts': `import { test, expect } from 'e2e';
test('home', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('heading', { name: 'Home' })).toBeVisible();
});`,
      'tests/other.e2e.ts': `import { test } from 'e2e'; test('not selected', async () => { throw new Error('must not run'); });`,
    });
    const events: RunEvent[] = [];
    const outcome = await run({
      cwd: fixture.dir,
      config: { targets: [webTarget('web', app.url)] },
      files: ['tests/home.e2e.ts'],
      onEvent: (event) => { events.push(event); },
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.status).toBe('passed');
    expect(outcome.report.run.summary).toMatchObject({ executed: 1, passed: 1, failed: 0 });
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['run-started', 'test-started', 'test-finished', 'run-finished']));
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', exitCode: 0, status: 'passed' });
    expect(outcome.reportPath).toBe(path.join(fixture.dir, '.e2e', 'report.json'));
    expect(JSON.parse(readFileSync(outcome.reportPath!, 'utf8'))).toEqual(outcome.report);
    expect(outcome).not.toHaveProperty('config');
    expect(outcome).not.toHaveProperty('results');
    assertValidReport(outcome.report);
  });

  it('intersects a JSON selection with file arguments before deciding which tests are focused', async () => {
    const fixture = project({
      'tests/cart.e2e.ts': "import { test } from 'e2e'; test('cart', async () => {});",
      'tests/login.e2e.ts': "import { test } from 'e2e'; test.only('login', async () => {});",
      'tests/orders.e2e.ts': "import { test } from 'e2e'; test('orders', async () => {});",
    });
    const options = {
      cwd: fixture.dir,
      config: { targets: [{ engine: createFakeEngine().engine, app: FAKE_APP }] },
      files: ['tests/cart.e2e.ts', 'tests/login.e2e.ts'],
      selection: { include: ['tests/orders.e2e.ts', 'tests/cart.e2e.ts'] },
    };
    const { pairs } = await list(options);
    expect(pairs.map(({ title, disposition }) => [title, disposition])).toEqual([
      ['cart', 'run'],
      ['login', 'filtered'],
      ['orders', 'filtered'],
    ]);
    expect(pairs.find((pair) => pair.title === 'login')?.reason).toContain('selection.include');
    const ci = { ...options, files: [], env: { CI: '1' } };
    const listed = await list(ci);
    expect(listed.pairs.filter((pair) => pair.disposition === 'run').map((pair) => pair.title)).toEqual(['cart', 'orders']);
    await expect(list({ ...ci, selection: { include: ['tests/login.e2e.ts'] } })).rejects.toMatchObject({ code: 'ONLY_IN_CI' });
    const { exitCode, report } = await run(options);
    expect(exitCode).toBe(0);
    expect(report.run.results.filter((result) => result.attempts.length > 0).map((result) => result.file)).toEqual(['tests/cart.e2e.ts']);
  });

  it('treats an empty JSON selection as no tests and rejects a stale entry even alongside a match', async () => {
    const fixture = project({ 'tests/cart.e2e.ts': "import { test } from 'e2e'; test('cart', async () => {});" });
    const options = { cwd: fixture.dir, config: { targets: [{ engine: createFakeEngine().engine, app: FAKE_APP }] } };
    const empty = { ...options, selection: { include: [] } };
    await expect(list(empty)).rejects.toMatchObject({ code: 'NO_TESTS' });
    const result = await run({ ...empty, passWithNoTests: true });
    expect(result.exitCode).toBe(0);
    expect(result.report.run.summary.executed).toBe(0);
    for (const entry of ['cart.e2e.ts', 'tests/*.e2e.ts', 'tests/cart.e2e.ts:1', 'tests', '../cart.e2e.ts']) {
      const selection = { include: ['tests/cart.e2e.ts', entry] };
      await expect(list({ ...options, selection, passWithNoTests: true })).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
        message: expect.stringContaining('selection.include[1]'),
      });
    }
  });

  it('returns failed assertions and completes engine cleanup without exiting the caller', async () => {
    const fake = createFakeEngine({ platform: 'test' });
    const fixture = project({ 'tests/failure.e2e.ts': `import { test, expect } from 'e2e'; test('fails', async () => { expect(1).toBe(2); });` });
    const outcome = await run({ cwd: fixture.dir, config: { targets: [{ name: 'fake', engine: fake.engine, app: FAKE_APP }] } });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.status).toBe('failed');
    expect(outcome.report.run.summary.failed).toBe(1);
    expect(outcome.report.run.results[0]?.attempts[0]?.cleanup).toBe('complete');
    expect(fake.events).toContain('dispose');
    assertValidReport(outcome.report);
  });

  it('runs past screen.pause() right away, and fails the test at the pause with PAUSE_UNAVAILABLE when CI is set', async () => {
    const fake = createFakeEngine({ platform: 'test' });
    const fixture = project({ 'tests/pause.e2e.ts': `import { test } from 'e2e';\ntest('pauses', async ({ screen }) => {\n  await screen.navigate('/');\n  await screen.pause();\n});\n` });
    const targets = [{ name: 'fake', engine: fake.engine, app: FAKE_APP }];
    const ci = process.env['CI'];

    try {
      delete process.env['CI'];
      const passed = await run({ cwd: fixture.dir, config: { targets } });
      expect(passed.exitCode).toBe(0);

      process.env['CI'] = '1';
      const failed = await run({ cwd: fixture.dir, config: { targets } });
      expect(failed.exitCode).toBe(1);

      expect(failed.report.run.results[0]?.attempts[0]?.error).toMatchObject({
        code: 'PAUSE_UNAVAILABLE',
        source: { file: 'tests/pause.e2e.ts', line: 4 },
      });
    } finally {
      if (ci === undefined) {
        delete process.env['CI'];
      } else {
        process.env['CI'] = ci;
      }
    }
  });

  it('cancels a browser run, executes teardown, and permits the next run', async () => {
    const fixture = project({ 'tests/cancel.e2e.ts': `import { writeFileSync } from 'node:fs';
import { test, expect } from 'e2e';
test.afterEach(() => writeFileSync(new URL('../cleanup.txt', import.meta.url), 'complete'));
test('waits', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('heading', { name: 'never appears' })).toBeVisible();
});` });
    const controller = new AbortController();
    const outcome = await run({
      cwd: fixture.dir,
      config: { targets: [webTarget('web', app.url)] },
      interruptSignal: controller.signal,
      onEvent: (event) => { if (event.type === 'step' && event.progress.api === 'screen.navigate' && event.progress.phase === 'end') controller.abort(); },
    });
    expect(outcome.exitCode).toBe(130);
    expect(outcome.status).toBe('interrupted');
    expect(readFileSync(path.join(fixture.dir, 'cleanup.txt'), 'utf8')).toBe('complete');
    expect(outcome.report.run.results[0]?.attempts[0]?.cleanup).toBe('complete');
    const next = project({ 'tests/next.e2e.ts': `import { test } from 'e2e'; test('next', async () => {});` });
    expect((await run({ cwd: next.dir, config: { targets: [webTarget('web', app.url)] } })).exitCode).toBe(0);
  });

  it('loads an explicit file config and discovers it when config is omitted', async () => {
    const fixture = project({
      'e2e.config.ts': workerFakeConfigSource(2),
      'tests/a.e2e.ts': `import { test } from 'e2e'; test('a', async () => {});`,
      'tests/b.e2e.ts': `import { test } from 'e2e'; test('b', async () => {});`,
    });
    for (const config of ['e2e.config.ts', undefined]) {
      const outcome = await run({ cwd: fixture.dir, ...(config === undefined ? {} : { config }) });
      expect(outcome.exitCode).toBe(0);
      expect(outcome.report.run.summary.passed).toBe(2);
    }
  });

  it('executes the targets selected by the runtime config', async () => {
    const first = createFakeEngine();
    const second = createFakeEngine();
    const fixture = project({ 'tests/target.e2e.ts': `import { test } from 'e2e'; test('target', async () => {});` });
    const outcome = await run({
      cwd: fixture.dir,
      config: { targets: [first, second].map((fake, index) => ({ name: `target-${index}`, engine: fake.engine, app: FAKE_APP })) },
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.report.run.summary.passed).toBe(2);
    expect(first.events).toContain('dispose');
    expect(second.events).toContain('dispose');
  });

  it('selects with the list options: targets, tags, and grep', async () => {
    const fixture = project({
      'tests/shop.e2e.ts': `import { test } from 'e2e';
test('checkout pays', { tags: ['smoke'] }, async () => {});
test('checkout refunds', async () => { throw new Error('must not run'); });
test('login', { tags: ['smoke'] }, async () => { throw new Error('must not run'); });`,
    });
    const outcome = await run({
      cwd: fixture.dir,
      config: { targets: [createFakeEngine(), createFakeEngine()].map((fake, index) => ({ name: `target-${index}`, engine: fake.engine, app: FAKE_APP })) },
      targets: ['target-1'],
      tags: ['smoke'],
      grep: [/checkout/],
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.report.run.summary).toMatchObject({ executed: 1, passed: 1, failed: 0 });
    expect(outcome.report.run.results.filter((result) => result.status === 'passed').map((result) => [result.targetId, result.titlePath.at(-1)])).toEqual([['target-1', 'checkout pays']]);
  });

  it('returns configuration failures in the report and releases the run reservation', async () => {
    const fixture = project({ 'tests/empty.e2e.ts': `import { test } from 'e2e'; test('empty', async () => {});` });
    const fake = createFakeEngine({ platform: 'test' });
    const config = { targets: [{ name: 'fake', engine: fake.engine, app: FAKE_APP }] };
    const invalid = await run({ cwd: fixture.dir, config: { ...config, timeout: 0 } });
    expect(invalid.status).toBe('error');
    expect(invalid.exitCode).toBe(2);
    expect(invalid.report.run.errors[0]?.code).toBe('INVALID_CONFIG');
    expect((await run({ cwd: fixture.dir, config })).exitCode).toBe(0);
  });

  it('rejects overlapping calls before they can alter an active run', async () => {
    const fake = createFakeEngine({ platform: 'test' });
    const fixture = project({ 'tests/one.e2e.ts': `import { test } from 'e2e'; test('one', async () => {});` });
    const config = { targets: [{ name: 'fake', engine: fake.engine, app: FAKE_APP }] };
    let overlap: Promise<unknown> | undefined;
    const outcome = await run({
      cwd: fixture.dir, config,
      onEvent: (event) => {
        if (event.type === 'run-started') overlap = run({ cwd: fixture.dir, config }).catch((cause: unknown) => cause);
      },
    });
    expect(outcome.exitCode).toBe(0);
    expect(await overlap).toMatchObject({ code: 'RUNNER_BUSY', message: 'a public run is already in progress; await it before starting another' });
  });

  it('shares its reservation with another module instance', async () => {
    const copyModule = new URL('../../dist/run/public-run.js?other-realm', import.meta.url).href;
    const { runSuite: otherRun } = (await import(copyModule)) as typeof import('../../src/run/public-run.ts');
    const fake = createFakeEngine({ platform: 'test' });
    const fixture = project({ 'tests/one.e2e.ts': `import { test } from 'e2e'; test('one', async () => {});` });
    const config = { targets: [{ name: 'fake', engine: fake.engine, app: FAKE_APP }] };
    let refusal: Promise<unknown> | undefined;
    const outcome = await run({
      cwd: fixture.dir, config,
      onEvent: (event) => {
        if (event.type === 'run-started') refusal = otherRun({ cwd: fixture.dir, config }).catch((cause: unknown) => cause);
      },
    });
    expect(outcome.exitCode).toBe(0);
    expect(await refusal).toMatchObject({ code: 'RUNNER_BUSY' });
  });
});
