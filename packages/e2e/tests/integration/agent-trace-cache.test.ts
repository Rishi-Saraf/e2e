/**
 * The adaptive trace cache end to end: a first run records
 * the step's action trace, the second replays it zero-turn without invoking
 * the executor, a diverged trace hands the step over mid-step with the
 * replayedPrefix notice, and a passing step rewrites its entry. Real
 * Playwright observations and actions throughout.
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createScriptedInstance } from '../helpers/scripted-model.ts';
import { createFakeEngine, FAKE_APP_URL } from '../helpers/fake-engine.ts';
import {
  createProject,
  resultByTitle,
  runExisting,
  type FixtureProject,
  type RunOutcome,
} from '../helpers/run-project.ts';
import { readEntries, readOnlyEntry } from '../helpers/trace-cache.ts';
import type {
  ReplayedPrefix,
  StepExecutor,
  StepExecutorContext,
} from '@e2e-dev/core/lib/agent/executor';
import type { ActionTrace } from '@e2e-dev/core/lib/cache/trace';

const SUITE = `import { test, expect } from 'e2e';

test('cached step increments twice', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice');
  await expect(screen.getByRole('status')).toHaveText('2');
});
`;

interface ExecutorRecord {
  calls: number;
  prefixes: (ReplayedPrefix | undefined)[];
}

/**
 * Taps Increment until the counter reads 2, resuming after any replayed
 * prefix rather than redoing it. No AI SDK, no model.
 */
function twoTapExecutor(record: ExecutorRecord): StepExecutor {
  return {
    name: 'two-tap-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      record.prefixes.push(context.replayedPrefix);
      const alreadyDone = context.replayedPrefix?.replayedActions.length ?? 0;
      let observation = await context.observe();
      for (let tap = alreadyDone; tap < 2; tap += 1) {
        const id = nodeIdFor(observation.text, /button "Increment"/);
        await context.actions.tap({ id });
        observation = await context.observe();
      }
      if (!/"Counter"[^\n]*(text|value)="2"|status[^\n]*"2"/.test(observation.text)) {
        return { status: 'failed' as const, summary: 'the counter did not reach 2' };
      }
      return { status: 'passed' as const, summary: 'the counter shows 2' };
    },
  };
}

function actStep(outcome: RunOutcome) {
  const attempt = resultByTitle(outcome, 'cached step increments twice').attempts.at(-1)!;
  const step = attempt.steps.find((candidate) => candidate.api === 'agent.act');
  expect(step).toBeDefined();
  return step!;
}

function cacheDir(project: FixtureProject): string {
  return path.join(project.dir, '.e2e', 'cache');
}

/** Rewrites the single entry's payload in place: the shape of a store holding a stale or damaged recording. */
function rewriteOnlyEntry(project: FixtureProject, edit: (payload: ActionTrace) => ActionTrace): void {
  const { file, entry } = readOnlyEntry(project);
  writeFileSync(file, JSON.stringify({ ...entry, payload: edit(entry.payload) }, null, 2), 'utf8');
}

/** The one entry file's bytes and modification time, to prove a replay left it alone. */
function entryFileState(project: FixtureProject): { bytes: string; mtimeMs: number } {
  const { file } = readOnlyEntry(project);
  return { bytes: readFileSync(file, 'utf8'), mtimeMs: statSync(file).mtimeMs };
}

describe('trace cache: divergence hands the step over mid-step', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  let secondRun: RunOutcome;
  const first: ExecutorRecord = { calls: 0, prefixes: [] };
  const second: ExecutorRecord = { calls: 0, prefixes: [] };

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/act.e2e.ts': SUITE });
    const options = (record: ExecutorRecord) => ({
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        agents: { default: { executor: twoTapExecutor(record) } },
        cache: 'read-write' as const,
      },
    });
    await runExisting(project, options(first));
    // Sabotage the second recorded action's descriptor: relocation must fail
    // there, after the first action already replayed against the live page.
    rewriteOnlyEntry(project, (payload) => {
      const [firstTap, secondTap] = payload.actions;
      if (firstTap === undefined || secondTap?.name !== 'tap') throw new Error(`expected two taps, got ${JSON.stringify(payload.actions)}`);
      return { ...payload, actions: [firstTap, { ...secondTap, target: { ...secondTap.target, name: 'No Such Button' } }] };
    });
    secondRun = await withAcceleratedClock(() => runExisting(project, options(second)));
  }, 240_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('hands the executor the replayed prefix and still passes', () => {
    expect(secondRun.exitCode).toBe(0);
    expect(second.calls).toBe(1);
    const prefix = second.prefixes[0];
    expect(prefix).toBeDefined();
    expect(prefix!.replayedActions).toHaveLength(1);
    expect(prefix!.totalActions).toBe(2);
    expect(prefix!.stopReason).toBe('target-not-found');
    const step = actStep(secondRun);
    expect(step.cache).toMatchObject({
      mode: 'agent-concluded',
      reason: 'target-not-found',
      replayedActions: 1,
      totalActions: 2,
      detail: expect.stringMatching(/^at action 2 of 2, /u),
      write: 'saved',
    });
  });

  it('rewrites the entry on pass, healing the sabotaged descriptor', () => {
    const { entry } = readOnlyEntry(project);
    expect(entry.payload.actions[1]).toMatchObject({ name: 'tap', target: { name: 'Increment' } });
  });
});

const WRONG_EXPECT_SUITE = `import { test, expect } from 'e2e';

test('cached step increments twice', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice');
  await expect(screen.getByRole('status')).toHaveText('3', { timeout: 500 });
});
`;

const WRONG_EXPECT_WITH_TEARDOWN_SUITE = `import { test, expect } from 'e2e';

test.afterEach(async ({ app }) => {
  await app.open();
});

test('cached step increments twice', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice');
  await expect(screen.getByRole('status')).toHaveText('3', { timeout: 500 });
});
`;

describe('trace cache: unconfirmed traces are withheld and poisoned entries evicted', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  const records: ExecutorRecord[] = [];

  const options = () => {
    const record: ExecutorRecord = { calls: 0, prefixes: [] };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        agents: { default: { executor: twoTapExecutor(record) } },
        cache: 'read-write' as const,
      },
    };
  };

  beforeAll(async () => {
    app = await startFixtureApp();
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('teardown steps passing after the failure cannot confirm the implicated trace', async () => {
    project = createProject({ 'tests/act.e2e.ts': WRONG_EXPECT_WITH_TEARDOWN_SUITE });
    const outcome = await runExisting(project, options());
    expect(outcome.exitCode).not.toBe(0);
    // The afterEach hook's app.open passes with a higher step index than the
    // failed assertion; confirmation must stop at the failure, not at it.
    expect(existsSync(cacheDir(project))).toBe(false);
    project.cleanup();
  }, 120_000);

  it('evicts a previously good entry once its flow is implicated in a failure', async () => {
    project = createProject({ 'tests/act.e2e.ts': SUITE });
    await runExisting(project, options());
    expect(readdirSync(cacheDir(project))).toHaveLength(1);
    // Same instruction, stricter assertion: the replay self-finalizes, the
    // assertion fails, and the entry must be evicted rather than kept.
    writeFileSync(path.join(project.dir, 'tests', 'act.e2e.ts'), WRONG_EXPECT_SUITE, 'utf8');
    const outcome = await runExisting(project, options());
    expect(outcome.exitCode).not.toBe(0);
    expect(records.at(-1)!.calls).toBe(0);
    expect(readdirSync(cacheDir(project))).toHaveLength(0);
  }, 240_000);

  it('keeps a recording whose only check is a screenshot comparison the run ignores', async () => {
    project?.cleanup();
    project = createProject({
      'tests/act.e2e.ts': `import { test, expect } from 'e2e';

test('checked by a screenshot alone', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice');
  await expect(screen).toHaveScreenshot('counter.png');
});
`,
    });
    const ignoring = () => {
      const base = options();
      return { ...base, config: { ...base.config, ignoreSnapshots: true } };
    };
    expect((await runExisting(project, ignoring())).exitCode).toBe(0);
    expect(readdirSync(cacheDir(project))).toHaveLength(1);
    // The replay is still checked by nothing else, and its entry stays.
    expect((await runExisting(project, ignoring())).exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(0);
    expect(readdirSync(cacheDir(project))).toHaveLength(1);
  }, 240_000);
});

const PROVIDER_DOWN_ASSERT_SUITE = `import { test } from 'e2e';

test('cached step increments twice', async ({ app, agent }) => {
  await app.open();
  await agent.act('increment the counter twice');
  await agent.assert('the counter shows 2', { agent: 'judge' });
});
`;

const PROVIDER_DOWN_THEN_WRONG_AFTER_EACH_SUITE = `import { test, expect } from 'e2e';

test.afterEach(async ({ screen }) => {
  await expect(screen.getByRole('status')).toHaveText('3', { timeout: 500 });
});

test('cached step increments twice', async ({ app, agent }) => {
  await app.open();
  await agent.act('increment the counter twice');
  await agent.assert('the counter shows 2', { agent: 'judge' });
});
`;

/** A model whose provider never answers: every request fails, as with a missing key or an outage. */
const unreachableModel = createScriptedInstance('fake', 'unreachable', async () => {
  throw new Error('401 Unauthorized: no API key was provided');
});

/** The code the named step of the only test failed with. */
function stepErrorCode(outcome: RunOutcome, api: string): string | undefined {
  const attempt = resultByTitle(outcome, 'cached step increments twice').attempts.at(-1)!;
  return attempt.steps.find((candidate) => candidate.api === api)?.error?.code;
}

describe('trace cache: a model that never answered implicates nothing', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  const record: ExecutorRecord = { calls: 0, prefixes: [] };

  beforeAll(async () => {
    app = await startFixtureApp();
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  const recordEntry = async (): Promise<void> => {
    project = createProject({ 'tests/act.e2e.ts': SUITE });
    await runExisting(project, {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        agents: { default: { executor: twoTapExecutor(record) } },
        cache: 'read-write' as const,
      },
    });
  };

  it('keeps an entry replayed whole when a later judgment finds no model', async () => {
    await recordEntry();
    const recorded = entryFileState(project);
    writeFileSync(path.join(project.dir, 'tests', 'act.e2e.ts'), PROVIDER_DOWN_ASSERT_SUITE, 'utf8');
    const outcome = await runExisting(project, {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        agents: { default: { executor: twoTapExecutor(record) }, judge: { model: unreachableModel } },
        cache: 'read-write' as const,
      },
    });
    expect(outcome.exitCode).not.toBe(0);
    expect(actStep(outcome).cache?.mode).toBe('self-finalized');
    expect(stepErrorCode(outcome, 'agent.assert')).toBe('MODEL_PROVIDER_FAILED');
    expect(entryFileState(project)).toEqual(recorded);
    project.cleanup();
  }, 240_000);

  it('keeps an entry whose replay handed off to a model that never answered', async () => {
    await recordEntry();
    rewriteOnlyEntry(project, (payload) => {
      const [firstTap, secondTap] = payload.actions;
      if (firstTap === undefined || secondTap?.name !== 'tap') throw new Error(`expected two taps, got ${JSON.stringify(payload.actions)}`);
      return { ...payload, actions: [firstTap, { ...secondTap, target: { ...secondTap.target, name: 'No Such Button' } }] };
    });
    const handedOff = entryFileState(project);
    const outcome = await withAcceleratedClock(() => runExisting(project, {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        agents: { default: { model: unreachableModel } },
        cache: 'read-write' as const,
      },
    }));
    expect(outcome.exitCode).not.toBe(0);
    expect(actStep(outcome).cache).toMatchObject({ mode: 'agent-concluded', reason: 'target-not-found', replayedActions: 1 });
    expect(stepErrorCode(outcome, 'agent.act')).toBe('MODEL_PROVIDER_FAILED');
    expect(entryFileState(project)).toEqual(handedOff);
    project.cleanup();
  }, 240_000);

  it('still evicts the replayed entry when a later assertion fails on the app', async () => {
    await recordEntry();
    writeFileSync(path.join(project.dir, 'tests', 'act.e2e.ts'), PROVIDER_DOWN_THEN_WRONG_AFTER_EACH_SUITE, 'utf8');
    const outcome = await runExisting(project, {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        agents: { default: { executor: twoTapExecutor(record) }, judge: { model: unreachableModel } },
        cache: 'read-write' as const,
      },
    });
    expect(outcome.exitCode).not.toBe(0);
    expect(actStep(outcome).cache?.mode).toBe('self-finalized');
    expect(stepErrorCode(outcome, 'agent.assert')).toBe('MODEL_PROVIDER_FAILED');
    expect(readEntries(project)).toHaveLength(0);
    project.cleanup();
  }, 240_000);
});

const STORAGE_SUITE = `import { test, expect } from 'e2e';

test('saves the marker', async ({ agent, screen }) => {
  await screen.navigate('/storage');
  await agent.act('save the marker');
  await expect(screen.getByLabel('Marker')).toHaveText('saved');
});
`;

/** Taps "Save marker" once (unless a replayed prefix already did) and checks the marker. */
function saveMarkerExecutor(record: ExecutorRecord): StepExecutor {
  return {
    name: 'save-marker-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      record.prefixes.push(context.replayedPrefix);
      let observation = await context.observe();
      if ((context.replayedPrefix?.replayedActions.length ?? 0) === 0) {
        await context.actions.tap({ id: nodeIdFor(observation.text, /button "Save marker"/) });
        observation = await context.observe();
      }
      if (!/"Marker"[^\n]*text="saved"/.test(observation.text)) {
        return { status: 'failed' as const, summary: 'the marker was not saved' };
      }
      return { status: 'passed' as const, summary: 'the marker reads saved' };
    },
  };
}

describe('trace cache: the recorded end state gates self-finalization', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  const records: ExecutorRecord[] = [];

  const options = () => {
    const record: ExecutorRecord = { calls: 0, prefixes: [] };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        reporters: ['json'] as const,
        agents: { default: { executor: saveMarkerExecutor(record) } },
        cache: 'read-write' as const,
      },
    };
  };

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/storage.e2e.ts': STORAGE_SUITE });
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('records the effect of a same-path mutation as end anchors and replays on them', async () => {
    const first = await runExisting(project, options());
    expect(first.exitCode).toBe(0);
    const { entry } = readOnlyEntry(project);
    expect(entry.payload.startPath).toBe('/storage');
    expect(entry.payload.endPath).toBe('/storage');
    expect(entry.payload.endAnchors).toContainEqual({ role: 'status', name: 'Marker', text: 'saved' });

    const second = await runExisting(project, options());
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(0);
    const step = resultByTitle(second, 'saves the marker').attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!;
    expect(step.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 1, totalActions: 1 });
  }, 240_000);
});

const TOOLS_ONLY_SUITE = `import { test } from 'e2e';

test('tools-only step', async ({ agent }) => {
  await agent.act('do the work with your own tools');
});
`;

describe('trace cache: an engine-independent executor is not gated by the cache', () => {
  it('skips the end-state observation when the executor recorded no actions', async () => {
    const project = createProject({ 'tests/tools.e2e.ts': TOOLS_ONLY_SUITE });
    let executorFinished = false;
    let observationsAfterStep = 0;
    const { engine, operations } = createFakeEngine({
      observe: () => {
        if (executorFinished) observationsAfterStep += 1;
      },
    });
    try {
      const outcome = await runExisting(project, {
        appUrl: FAKE_APP_URL,
        config: {
          targets: [{ name: 'toy', engine }],
          cache: 'read-write',
          agents: {
            default: {
              executor: {
                name: 'observation-only-executor',
                async runStep(context) {
                  await context.observe();
                  executorFinished = true;
                  return { status: 'passed', summary: 'the screen already matches' };
                },
              },
            },
          },
        },
      });
      expect(outcome.exitCode).toBe(0);
      assertValidReport(outcome.report);
      expect(operations.some((operation) => operation.method === 'observe')).toBe(true);
      expect(executorFinished).toBe(true);
      expect(observationsAfterStep).toBe(0);
      expect(existsSync(cacheDir(project))).toBe(false);
    } finally {
      project.cleanup();
    }
  });
});

describe('trace cache: modes', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  it('--no-cache overrides the config: nothing is recorded, and an entry recorded without it is left untouched', async () => {
    const project = createProject({ 'tests/act.e2e.ts': SUITE });
    const options = (record: ExecutorRecord, noCache: boolean) => ({
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        agents: { default: { executor: twoTapExecutor(record) } },
        cache: 'read-write' as const,
      },
      runOptions: { noCache },
    });
    try {
      const uncached: ExecutorRecord = { calls: 0, prefixes: [] };
      const first = await runExisting(project, options(uncached, true));
      expect(first.exitCode).toBe(0);
      expect(uncached.calls).toBe(1);
      expect(existsSync(cacheDir(project))).toBe(false);
      expect(actStep(first).cache).toBeUndefined();

      const second = await runExisting(project, options({ calls: 0, prefixes: [] }, false));
      expect(second.exitCode).toBe(0);
      const recorded = entryFileState(project);

      // Neither replayed nor rewritten: the entry keeps its bytes and its mtime.
      const again: ExecutorRecord = { calls: 0, prefixes: [] };
      const third = await runExisting(project, options(again, true));
      expect(third.exitCode).toBe(0);
      expect(again.calls).toBe(1);
      expect(actStep(third).cache).toBeUndefined();
      expect(entryFileState(project)).toEqual(recorded);
    } finally {
      project.cleanup();
    }
  }, 180_000);

  it('caches by default, and CI demotes an unset mode to read-only: it replays the entry and never rewrites it', async () => {
    const project = createProject({ 'tests/act.e2e.ts': SUITE });
    const options = (record: ExecutorRecord, env?: NodeJS.ProcessEnv) => ({
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        agents: { default: { executor: twoTapExecutor(record) } },
      },
      ...(env === undefined ? {} : { runOptions: { env } }),
    });
    try {
      const first = await runExisting(project, options({ calls: 0, prefixes: [] }));
      expect(first.exitCode).toBe(0);
      expect(readdirSync(cacheDir(project))).toHaveLength(1);

      // An entry from before the occurrence fields: a read-write replay would complete and rewrite it.
      const { file, entry } = readOnlyEntry(project);
      const { testId, targetId, instructionDigest } = entry.payload.recordedFor!;
      writeFileSync(file, JSON.stringify({ ...entry, payload: { ...entry.payload, recordedFor: { testId, targetId, instructionDigest } } }), 'utf8');
      const legacy = entryFileState(project);
      const inCi: ExecutorRecord = { calls: 0, prefixes: [] };
      const second = await runExisting(project, options(inCi, { ...process.env, APP_URL: app.url, CI: '1' }));
      expect(second.exitCode).toBe(0);
      expect(inCi.calls).toBe(0);
      expect(actStep(second).cache).toEqual({ mode: 'self-finalized', replayedActions: 2, totalActions: 2, entry: expect.stringMatching(/^[0-9a-f]{64}$/u) });
      expect(entryFileState(project)).toEqual(legacy);
    } finally {
      project.cleanup();
    }
  }, 180_000);
});

const FAILS_FIRST_ATTEMPT_SUITE = `import { existsSync, rmSync } from 'node:fs';
import { test, expect } from 'e2e';

const failOnce = new URL('../fail-once', import.meta.url);

test('cached step increments twice', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice');
  if (existsSync(failOnce)) {
    rmSync(failOnce);
    throw new Error('the first attempt fails before anything verified the step');
  }
  await expect(screen.getByRole('status')).toHaveText('2');
});
`;

describe('trace cache: --strict-cache never writes the cache', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  const options = (record: ExecutorRecord, strictCache: boolean) => ({
    appUrl: app.url,
    config: {
      tests: 'tests/**/*.e2e.ts',
      agents: { default: { executor: twoTapExecutor(record) } },
      cache: 'read-write' as const,
      retries: 1,
    },
    runOptions: { strictCache },
  });

  it('replays on a retry and leaves the entry exactly as recorded when the first attempt fails', async () => {
    const project = createProject({ 'tests/act.e2e.ts': FAILS_FIRST_ATTEMPT_SUITE });
    try {
      const recording = await runExisting(project, options({ calls: 0, prefixes: [] }, false));
      expect(recording.exitCode).toBe(0);
      const recorded = entryFileState(project);
      const entry = path.basename(readOnlyEntry(project).file, '.json');

      writeFileSync(path.join(project.dir, 'fail-once'), '', 'utf8');
      const strict: ExecutorRecord = { calls: 0, prefixes: [] };
      const outcome = await runExisting(project, options(strict, true));
      expect(outcome.exitCode).toBe(0);
      const attempts = resultByTitle(outcome, 'cached step increments twice').attempts;
      expect(attempts.map((attempt) => attempt.status)).toEqual(['failed', 'passed']);
      expect(strict.calls).toBe(0);
      for (const attempt of attempts) {
        expect(attempt.steps.find((step) => step.api === 'agent.act')?.cache).toEqual({
          mode: 'self-finalized',
          replayedActions: 2,
          totalActions: 2,
          entry,
        });
      }
      expect(entryFileState(project)).toEqual(recorded);
    } finally {
      project.cleanup();
    }
  }, 180_000);

  it('fails a never-recorded step with REPLAY_MISSING on every attempt, without running or recording it', async () => {
    const project = createProject({ 'tests/act.e2e.ts': SUITE });
    try {
      const strict: ExecutorRecord = { calls: 0, prefixes: [] };
      const outcome = await runExisting(project, options(strict, true));
      expect(outcome.exitCode).toBe(2);
      expect(strict.calls).toBe(0);
      const { attempts } = resultByTitle(outcome, 'cached step increments twice');
      // A configuration failure: no retry can record what is missing.
      expect(attempts).toHaveLength(1);
      const step = attempts[0]!.steps.find((s) => s.api === 'agent.act')!;
      expect(step.error?.code).toBe('REPLAY_MISSING');
      expect(step.error?.message).toContain('this step has no recording, and cache.strict hands no step to the agent; record it with a read-write run without --strict-cache and commit the new entry under .e2e/cache');
      expect(step.cache).toMatchObject({ mode: 'missed', reason: 'no-entry', replayedActions: 0 });
      expect(existsSync(cacheDir(project))).toBe(false);
    } finally {
      project.cleanup();
    }
  }, 180_000);

  it('fails the step of an executor that declares cache off, without running it', async () => {
    const project = createProject({ 'tests/act.e2e.ts': SUITE });
    try {
      const record: ExecutorRecord = { calls: 0, prefixes: [] };
      const base = options(record, true);
      const uncached = { ...base, config: { ...base.config, agents: { default: { executor: { ...twoTapExecutor(record), cache: 'off' as const } } } } };
      const outcome = await runExisting(project, uncached);
      expect(outcome.exitCode).toBe(2);
      expect(record.calls).toBe(0);
      const step = resultByTitle(outcome, 'cached step increments twice').attempts[0]!.steps.find((s) => s.api === 'agent.act')!;
      expect(step.error?.code).toBe('REPLAY_MISSING');
      expect(step.error?.message).toContain(`executor "two-tap-executor" declares cache: 'off'`);
    } finally {
      project.cleanup();
    }
  }, 180_000);
});
