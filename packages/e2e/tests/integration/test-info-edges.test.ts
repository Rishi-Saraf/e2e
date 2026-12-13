/**
 * Edge cases of `testInfo` and annotations: a body left running past its
 * timeout, serial members' `outputDir`, a test declared in an imported
 * module, a worker that dies mid-test, secrets an annotation spells out, a
 * setup that saves no session, an annotation that throws when read, and two
 * programmatic runs at once.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, runExisting, runProject, runProjectWithConfigFile, workerFakeConfigSource, type RunOutcome } from '../helpers/run-project.ts';

describe('testInfo edge cases', () => {
  it('refuses test.info() from a body past its timeout instead of handing it the next test', async () => {
    const { engine } = createFakeEngine();
    const { outcome, project } = await runProject(
      {
        'tests/late.e2e.ts': `import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

// A timeout discards the file's realm, so the gate lives on globalThis for 'second' to open.
globalThis.__gate ??= (() => {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
})();
let root;

test('first', { timeout: 300 }, async ({}, testInfo) => {
  root = testInfo.config.projectRoot;
  await globalThis.__gate.promise;
  try {
    test.info().annotations.push({ type: 'leaked-from', description: 'first' });
    writeFileSync(path.join(root, 'late.txt'), 'leaked');
  } catch (error) {
    writeFileSync(path.join(root, 'late.txt'), error.code);
  }
});

test('second', async () => {
  globalThis.__gate.release();
  await new Promise((resolve) => setTimeout(resolve, 200));
});
`,
      },
      { config: engineConfig(engine, { retries: 0 }) },
    );
    try {
      assertValidReport(outcome.report);
      const byTitle = (title: string) => outcome.report.run.results.find((result) => result.titlePath.at(-1) === title)!;
      expect(byTitle('first').status).toBe('timed-out');
      expect(byTitle('second').status).toBe('passed');
      expect(byTitle('second').annotations).toBeUndefined();
      expect(readFileSync(path.join(project.dir, 'late.txt'), 'utf8')).toBe('CANCELLED');
    } finally {
      project.cleanup();
    }
  });

  it('gives each serial member its own outputDir inside the group attempt', async () => {
    const { engine } = createFakeEngine();
    const { outcome, project } = await runProject(
      {
        'tests/serial.e2e.ts': `import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'e2e';

describe('flow', { serial: true }, () => {
  for (const title of ['one', 'two']) {
    test(title, async ({}, testInfo) => {
      writeFileSync(testInfo.outputPath('log.txt'), title);
      appendFileSync(path.join(testInfo.config.projectRoot, 'dirs.txt'), testInfo.outputDir + '\\n');
    });
  }
});
`,
      },
      { config: engineConfig(engine, { retries: 0 }) },
    );
    try {
      expect(outcome.exitCode).toBe(0);
      const dirs = readFileSync(path.join(project.dir, 'dirs.txt'), 'utf8').trim().split('\n');
      expect(dirs).toHaveLength(2);
      expect(new Set(dirs).size).toBe(2);
      expect(path.dirname(dirs[0]!)).toBe(path.dirname(dirs[1]!));
      expect(dirs.map((dir) => readFileSync(path.join(dir, 'log.txt'), 'utf8'))).toEqual(['one', 'two']);
    } finally {
      project.cleanup();
    }
  });

  it('names the declaring module in testInfo.file when the test file imports it', async () => {
    const { engine } = createFakeEngine();
    const { outcome, project } = await runProject(
      {
        'tests/entry.e2e.ts': `import './declared.ts';\n`,
        'tests/declared.ts': `import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

test('declared elsewhere', async ({}, testInfo) => {
  writeFileSync(path.join(testInfo.config.projectRoot, 'where.json'), JSON.stringify({ file: testInfo.file, line: testInfo.line }));
});
`,
      },
      { config: engineConfig(engine, { retries: 0 }) },
    );
    try {
      expect(outcome.exitCode).toBe(0);
      const where = JSON.parse(readFileSync(path.join(project.dir, 'where.json'), 'utf8')) as { file: string; line: number };
      const source = outcome.report.run.results[0]!.source;
      expect(source?.file).toBe('tests/declared.ts');
      expect(where).toEqual({ file: path.join(project.dir, 'tests', 'declared.ts'), line: source?.line });
    } finally {
      project.cleanup();
    }
  });

  it('keeps declared annotations on the result of a test whose worker crashed', async () => {
    const { outcome, project } = await runProjectWithConfigFile(
      {
        'tests/crash.e2e.ts': `import { test } from 'e2e';

test('crashes', { annotation: { type: 'issue', description: 'https://example.com/1' } }, async () => {
  process.exit(7);
});
`,
      },
      { configSource: workerFakeConfigSource(1, '\n  retries: 0,') },
    );
    try {
      assertValidReport(outcome.report);
      const result = outcome.report.run.results[0]!;
      expect(result.status).toBe('failed');
      expect(result.attempts.at(-1)?.error?.code).toBe('WORKER_CRASH');
      expect(result.attempts.at(-1)?.annotations).toEqual([{ type: 'issue', description: 'https://example.com/1' }]);
      expect(result.annotations).toEqual([{ type: 'issue', description: 'https://example.com/1' }]);
    } finally {
      project.cleanup();
    }
  });

  it('keeps a guest secret redacted when afterAll reads a retained testInfo after the guest ledger is released', async () => {
    const value = 'guest-only-code-583129';
    const { engine } = createFakeEngine({ scene: () => [{ id: 'code', role: 'textbox', name: 'Code', value: '' }] });
    const { outcome, project } = await runProject(
      {
        'tests/guest.e2e.ts': `import { writeFileSync } from 'node:fs';
import { test, secrets } from 'e2e';

let retained;
test('guest failure', async ({ app, context }, testInfo) => {
  retained = testInfo;
  await app.open();
  const guest = await context.create({ name: 'guest' });
  await guest.app.open('/');
  await guest.screen.getByLabel('Code').fill(secrets.get('CODE'));
  await guest.close();
  throw new Error('saw ${value}');
});

test.afterAll(() => {
  writeFileSync(new URL('../retained.json', import.meta.url), JSON.stringify([retained.error, ...retained.errors]));
});
`,
      },
      { config: engineConfig(engine, { retries: 0, secrets: { CODE: () => value } }) },
    );
    try {
      const expected = { message: 'saw <secret:CODE>', phase: 'body' };
      expect(outcome.report.run.results[0]?.attempts[0]?.error).toMatchObject(expected);
      const retained = readFileSync(path.join(project.dir, 'retained.json'), 'utf8');
      expect(JSON.parse(retained)).toMatchObject([expected, expected]);
      expect(retained).not.toContain(value);
    } finally {
      project.cleanup();
    }
  });

  it('redacts a provider key in the declared annotations of a test that never runs', async () => {
    const key = 'sk-probe-Zq81xK2mWv7Lr9Tn4Hc6';
    const previous = process.env['OPENAI_API_KEY'];
    process.env['OPENAI_API_KEY'] = key;
    try {
      const { engine } = createFakeEngine();
      const { outcome, project } = await runProject(
        {
          'tests/keys.e2e.ts': `import { test } from 'e2e';

const annotation = { type: 'key', description: 'key ' + process.env.OPENAI_API_KEY };
test('skipped one', { skip: true, annotation }, async () => {});
test('ran one', { annotation }, async () => {});
`,
        },
        { config: engineConfig(engine, { retries: 0 }) },
      );
      try {
        assertValidReport(outcome.report);
        const written = readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8');
        expect(written).not.toContain(key);
        const byTitle = (title: string) => outcome.report.run.results.find((result) => result.titlePath.at(-1) === title)!;
        expect(byTitle('skipped one').status).toBe('skipped');
        for (const title of ['skipped one', 'ran one']) {
          expect(byTitle(title).annotations).toEqual([{ type: 'key', description: 'key <secret:OPENAI_API_KEY>' }]);
        }
      } finally {
        project.cleanup();
      }
    } finally {
      if (previous === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = previous;
    }
  });

  it('redacts a provider key whole when a configured secret is its start, in a test that never runs and one that does', async () => {
    const key = 'sk-probe-Overlap-Zq81xK2mWv7Lr9Tn4Hc6';
    const previous = process.env['OPENAI_API_KEY'];
    process.env['OPENAI_API_KEY'] = key;
    try {
      const { engine } = createFakeEngine();
      const { outcome, project } = await runProject(
        {
          'tests/keys.e2e.ts': `import { test } from 'e2e';

const annotation = { type: 'key', description: 'key ' + process.env.OPENAI_API_KEY };
test('skipped one', { skip: true, annotation }, async () => {});
test('ran one', { annotation }, async ({}, testInfo) => {
  testInfo.annotations.push({ type: 'pushed', description: process.env.OPENAI_API_KEY });
});
`,
        },
        { config: engineConfig(engine, { retries: 0, secrets: { PREFIX: 'sk-probe-Overlap' } }) },
      );
      try {
        assertValidReport(outcome.report);
        const written = readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8');
        expect(written).not.toContain('Zq81xK2mWv7Lr9Tn4Hc6');
        expect(written).not.toContain('sk-probe-Overlap');
        const byTitle = (title: string) => outcome.report.run.results.find((result) => result.titlePath.at(-1) === title)!;
        expect(byTitle('skipped one').annotations).toEqual([{ type: 'key', description: 'key <secret:OPENAI_API_KEY>' }]);
      } finally {
        project.cleanup();
      }
    } finally {
      if (previous === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = previous;
    }
  });

  it('redacts an escape-split provider key in a declared skip reason, annotations, and errors', async () => {
    const key = 'sk-probe-Ansi-Zq81xK2mWv7Lr9Tn4Hc6';
    const previous = process.env['OPENAI_API_KEY'];
    process.env['OPENAI_API_KEY'] = key;
    try {
      const { engine } = createFakeEngine();
      const { outcome, project } = await runProject(
        {
          'tests/keys.e2e.ts': `import { test } from 'e2e';

const key = process.env.OPENAI_API_KEY;
const split = key.slice(0, 20) + '\\u001b[32m' + key.slice(20);
test('skipped one', { skip: 'blocked ' + split, annotation: { type: 'key', description: 'key ' + split } }, async () => {});
test('ran one', async ({}, testInfo) => {
  testInfo.annotations.push({ type: 'pushed', description: 'key ' + split });
  throw new Error('saw ' + split);
});
`,
        },
        { config: engineConfig(engine, { retries: 0 }) },
      );
      try {
        assertValidReport(outcome.report);
        const written = readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8');
        expect(written).not.toContain('Wv7Lr9Tn4Hc6');
        expect(written).not.toContain(key);
        const byTitle = (title: string) => outcome.report.run.results.find((result) => result.titlePath.at(-1) === title)!;
        expect(byTitle('skipped one').skip?.reason).toBe('blocked <secret:OPENAI_API_KEY>');
        expect(byTitle('skipped one').annotations).toEqual([{ type: 'key', description: 'key <secret:OPENAI_API_KEY>' }]);
        expect(byTitle('ran one').annotations).toEqual([{ type: 'pushed', description: 'key <secret:OPENAI_API_KEY>' }]);
        expect(byTitle('ran one').attempts[0]!.error!.message).toBe('saw <secret:OPENAI_API_KEY>');
      } finally {
        project.cleanup();
      }
    } finally {
      if (previous === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = previous;
    }
  });

  it('redacts a provider key a test exports in its body, after its last step, from its annotations and error', async () => {
    const annotationKey = 'sk-probe-Body-Ql42vN8cXk3Rw7Jm5Ty1';
    const errorKey = 'sk-probe-Err-Zm91bK4pWs6Vx2Dn8Hq3';
    const previous = process.env['OPENAI_API_KEY'];
    const { engine } = createFakeEngine();
    try {
      const { outcome, project } = await runProject(
        {
          'tests/keys.e2e.ts': `import { test } from 'e2e';

const original = process.env.OPENAI_API_KEY;
test.afterEach(() => {
  if (original === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = original;
});

test('exports a key', async ({}, testInfo) => {
  process.env.OPENAI_API_KEY = ${JSON.stringify(annotationKey)};
  testInfo.annotations.push({ type: 'key', description: 'key ' + process.env.OPENAI_API_KEY });
});

test('throws a key', async () => {
  process.env.OPENAI_API_KEY = ${JSON.stringify(errorKey)};
  throw new Error('saw ' + process.env.OPENAI_API_KEY);
});
`,
        },
        { config: engineConfig(engine, { retries: 0 }) },
      );
      try {
        assertValidReport(outcome.report);
        const written = readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8');
        expect(written).not.toContain('Ql42vN8cXk3Rw7Jm5Ty1');
        expect(written).not.toContain('Zm91bK4pWs6Vx2Dn8Hq3');
        const byTitle = (title: string) => outcome.report.run.results.find((result) => result.titlePath.at(-1) === title)!;
        expect(byTitle('exports a key').annotations).toEqual([{ type: 'key', description: 'key <secret:OPENAI_API_KEY>' }]);
        expect(byTitle('throws a key').attempts[0]!.error!.message).toBe('saw <secret:OPENAI_API_KEY>');
      } finally {
        project.cleanup();
      }
    } finally {
      if (previous === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = previous;
    }
  });

  it('fails a setup that saves no session through its verdict, so a kept testInfo agrees with the record', async () => {
    const { engine } = createFakeEngine({ storage: true });
    const { outcome, project } = await runProject(
      {
        'tests/auth.setup.e2e.ts': `import { writeFileSync } from 'node:fs';
import { test } from 'e2e';

let kept;
test.afterAll(() => {
  writeFileSync(new URL('../kept.json', import.meta.url), JSON.stringify({ status: kept.status, error: kept.error, errors: kept.errors.map((error) => error.code) }));
});
test.setup('login', { sessions: ['user'] }, async ({}, testInfo) => {
  kept = testInfo;
});
`,
        'tests/uses.e2e.ts': `import { test } from 'e2e';
test('uses the session', { session: 'user' }, async () => {});
`,
      },
      { config: engineConfig(engine, { retries: 0 }) },
    );
    try {
      assertValidReport(outcome.report);
      const result = outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === 'login');
      expect(result!.status).toBe('failed');
      const recorded = result!.attempts.at(-1)!.error!;
      expect(recorded).toMatchObject({ code: 'SESSION_CONTRACT', phase: 'body' });
      const kept = JSON.parse(readFileSync(path.join(project.dir, 'kept.json'), 'utf8')) as Record<string, unknown>;
      expect(kept).toMatchObject({ status: 'failed', error: { code: 'SESSION_CONTRACT', phase: 'body', message: recorded.message }, errors: ['SESSION_CONTRACT'] });
    } finally {
      project.cleanup();
    }
  });

  it('drops an annotation that throws when read and still closes the session', async () => {
    let closed = 0;
    const { engine } = createFakeEngine({
      onClose: () => {
        closed += 1;
      },
    });
    const { outcome, project } = await runProject(
      {
        'tests/getter.e2e.ts': `import { test } from 'e2e';

test('pushes a getter', async ({ app }, testInfo) => {
  void app;
  testInfo.annotations.push({ type: 'kept', description: 'sibling' });
  // Read once the attempt ended, where test.info() throws.
  testInfo.annotations.push({ type: 'late', get description() { return test.info().title; } });
  testInfo.annotations.push({ get type() { throw new Error('unreadable'); } });
});

test('runs after', async ({ app }) => {
  void app;
});
`,
      },
      { config: engineConfig(engine, { retries: 0 }) },
    );
    try {
      assertValidReport(outcome.report);
      expect(outcome.report.run.results.map((result) => result.status)).toEqual(['passed', 'passed']);
      expect(outcome.report.run.results[0]!.annotations).toEqual([{ type: 'kept', description: 'sibling' }]);
      expect(closed).toBe(2);
    } finally {
      project.cleanup();
    }
  });

  it('keeps the newer programmatic run\'s worker env when the older one ends first, and restores the original after both', async () => {
    const shared = globalThis as unknown as { olderStarted: () => void; olderGate: Promise<void> };
    let olderStarted!: () => void;
    const olderRunning = new Promise<void>((resolve) => {
      olderStarted = resolve;
    });
    let releaseOlder!: () => void;
    shared.olderStarted = olderStarted;
    shared.olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let newerStarting!: () => void;
    const newerInStart = new Promise<void>((resolve) => {
      newerStarting = resolve;
    });
    let releaseNewer!: () => void;
    const newerHeld = new Promise<void>((resolve) => {
      releaseNewer = resolve;
    });
    const slow = createFakeEngine({
      onStart: async () => {
        newerStarting();
        await newerHeld;
      },
    });
    const olderProject = createProject({
      'tests/older.e2e.ts': `import { test } from 'e2e';
test('holds', async () => {
  globalThis.olderStarted();
  await globalThis.olderGate;
});
`,
    });
    const newerProject = createProject({
      'tests/newer.e2e.ts': `import { test } from 'e2e';
test('reads its env', async ({ app }, testInfo) => {
  void app;
  testInfo.annotations.push({ type: 'env', description: process.env.TEST_WORKER_INDEX + '/' + process.env.TEST_PARALLEL_INDEX });
});
`,
    });
    const original = { TEST_WORKER_INDEX: process.env['TEST_WORKER_INDEX'], TEST_PARALLEL_INDEX: process.env['TEST_PARALLEL_INDEX'] };
    process.env['TEST_WORKER_INDEX'] = 'outer-worker';
    process.env['TEST_PARALLEL_INDEX'] = 'outer-parallel';
    try {
      const older = runExisting(olderProject, { config: engineConfig(createFakeEngine().engine, { retries: 0 }) });
      const olderSettled = older.then(() => undefined, () => undefined);
      let newer: Promise<RunOutcome> | undefined;
      try {
        await olderRunning;
        newer = runExisting(newerProject, { config: engineConfig(slow.engine, { retries: 0 }) });
        await newerInStart;
        releaseOlder();
        expect((await older).exitCode).toBe(0);
        // The newer run's worker is still live: the older one's end must not put back the original values.
        expect(process.env['TEST_WORKER_INDEX']).toBe('0');
        expect(process.env['TEST_PARALLEL_INDEX']).toBe('0');
      } finally {
        releaseOlder();
        releaseNewer();
        await olderSettled;
        await newer?.catch(() => undefined);
      }
      const newerOutcome = await newer!;
      expect(newerOutcome.exitCode).toBe(0);
      expect(newerOutcome.report.run.results[0]!.annotations).toEqual([{ type: 'env', description: '0/0' }]);
      expect(process.env['TEST_WORKER_INDEX']).toBe('outer-worker');
      expect(process.env['TEST_PARALLEL_INDEX']).toBe('outer-parallel');
    } finally {
      for (const [name, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      olderProject.cleanup();
      newerProject.cleanup();
    }
  });

  it('runs a second programmatic run while the first is still in engine start', async () => {
    const files = {
      // Naming `app` starts the engine worker, where the first run waits.
      'tests/a.e2e.ts': `import { test } from 'e2e';
test('passes', async ({ app }) => {
  void app;
});
`,
    };
    const originalWorkerIndex = process.env['TEST_WORKER_INDEX'];
    const originalParallelIndex = process.env['TEST_PARALLEL_INDEX'];
    let startBegan!: () => void;
    const started = new Promise<void>((resolve) => {
      startBegan = resolve;
    });
    let releaseStart!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const slow = createFakeEngine({
      onStart: async () => {
        startBegan();
        await held;
      },
    });
    const firstProject = createProject(files);
    const secondProject = createProject(files);
    try {
      const first = runExisting(firstProject, { config: engineConfig(slow.engine, { retries: 0 }) });
      // Drained in every case, so a failure below never leaves the first run going.
      const firstSettled = first.then(() => undefined, () => undefined);
      let second: RunOutcome;
      try {
        await started;
        second = await runExisting(secondProject, { config: engineConfig(createFakeEngine().engine, { retries: 0 }) });
      } finally {
        releaseStart();
        await firstSettled;
      }
      for (const outcome of [await first, second]) {
        expect(outcome.report.run.results.map((result) => result.status)).toEqual(['passed']);
        expect(outcome.exitCode).toBe(0);
      }
      expect(process.env['TEST_WORKER_INDEX']).toBe(originalWorkerIndex);
      expect(process.env['TEST_PARALLEL_INDEX']).toBe(originalParallelIndex);
    } finally {
      firstProject.cleanup();
      secondProject.cleanup();
    }
  });
});
