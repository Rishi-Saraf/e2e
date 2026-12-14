/**
 * `launch()`: a second context of the test's target, on a fresh
 * handle of its engine. Its steps are in the test's record under its name,
 * its video among the test's artifacts, its agent's recordings keyed by its
 * name, and it closes with the test or through its own `close()`.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { encodeSync } from '@swc/anyfiles-image';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { RunOutcome } from '../../src/run/runner.ts';
import { createFakeEngine, FAKE_APP, FAKE_APP_URL, type FakeEngineBehavior, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { TestError } from '@e2e-dev/core/lib/engine/index';
import { defineEngine } from '../helpers/engine-runtime.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, resultByTitle, runExisting, runProject, type FixtureProject } from '../helpers/run-project.ts';
import { readEntries } from '../helpers/trace-cache.ts';

const SETUP = `import { test } from 'e2e';

test.setup('signs the author in', { sessions: ['author'] }, async ({ app, session }) => {
  await app.open();
  await session.save('author');
});

test.setup('signs the reviewer in', { sessions: ['reviewer'] }, async ({ app, session }) => {
  await app.open();
  await session.save('reviewer');
});

test.setup('signs a stranger in', { sessions: ['stranger'] }, async ({ app, session }) => {
  await app.open();
  await session.save('stranger');
});
`;

const SUITE = `import { test, expect, describe } from 'e2e';

const refusal = async (making) => {
  try {
    await making;
  } catch (cause) {
    return cause.code + ': ' + cause.message;
  }
  return 'made';
};

test('two users drive the app', { session: 'author', sessions: ['reviewer'] }, async ({ app, screen, context, launch }) => {
  const reviewer = await launch({ name: 'reviewer', session: 'reviewer' });
  globalThis.contextCreateFacts = { name: reviewer.name, target: reviewer.target, own: context.name };
  await app.open();
  await reviewer.screen.navigate('/review');
  await screen.getByRole('button', 'Increment').tap();
  await expect(reviewer.screen.getByRole('status', 'Count')).toHaveText('0');
  await reviewer.screen.getByRole('button', 'Increment').tap();
  await reviewer.screen.getByRole('button', 'Increment').tap();
  await expect(screen.getByRole('status', 'Count')).toHaveText('1');
  await expect(reviewer.screen.getByRole('status', 'Count')).toHaveText('2');
});

test('closes a context early and reserves the name', async ({ app, launch }) => {
  await app.open();
  const guest = await launch({ name: 'guest' });
  await guest.screen.navigate('/first');
  await guest.close();
  await guest.close();
  const after = await refusal(guest.screen.navigate('/after-close'));
  const duplicate = await refusal(launch({ name: 'GUEST' }));
  expect(duplicate).toContain('already used');
  globalThis.contextCreateClosed = { after };
});

test('opens two peers', async ({ app, launch }) => {
  await app.open();
  const second = await launch({ name: 'second' });
  const third = await launch({ name: 'third' });
  await third.screen.navigate('/third');
  await second.screen.navigate('/second');
});

test('refuses invalid launches', { sessions: ['reviewer'] }, async ({ app, context, launch }) => {
  await app.open();
  const open = await launch({ name: 'open' });
  globalThis.contextCreateRefused = {
    named: (await launch({ name: 'Context-1' })).name,
    unnamed: await refusal(launch({})),
    missing: await refusal(launch()),
    blank: await refusal(launch({ name: '' })),
    path: await refusal(launch({ name: '../up' })),
    own: await refusal(launch({ name: 'default' })),
    ownCase: await refusal(launch({ name: 'Default' })),
    twice: await refusal(launch({ name: 'open' })),
    otherCase: await refusal(launch({ name: 'OPEN' })),
    video: await refusal(launch({ name: 'Video' })),
    part: await refusal(launch({ name: 'guest-part2' })),
    extra: await refusal(launch({ name: 'other', sesion: 'reviewer' })),
    both: await refusal(launch({ name: 'other', session: 'reviewer', storage: new Blob() })),
    badStorage: await refusal(launch({ name: 'other', storage: 'wrong' })),
    badSignal: await refusal(launch({ name: 'other', signal: {} })),
    cancelled: await refusal(launch({ name: 'other', signal: AbortSignal.abort() })),
    unlisted: await refusal(launch({ name: 'other', session: 'stranger' })),
    closeOwn: await refusal(context.close()),
    fromMade: typeof open.create,
  };
});

test('both users ask the agent the same thing', async ({ app, agent, screen, launch }) => {
  const reviewer = await launch({ name: 'reviewer' });
  await app.open();
  await reviewer.screen.navigate('/');
  await agent.act('increment the counter');
  await reviewer.agent.act('increment the counter');
  await reviewer.agent.act('increment the counter');
  await expect(screen.getByRole('status', 'Count')).toHaveText('1');
  await expect(reviewer.screen.getByRole('status', 'Count')).toHaveText('2');
});

test('fails on the made context', async ({ app, launch }) => {
  await app.open();
  const reviewer = await launch({ name: 'reviewer' });
  await reviewer.screen.navigate('/');
  await reviewer.screen.getByRole('button', 'Never there').tap();
});

test('never awaits the context it makes', async ({ app, launch }) => {
  await app.open();
  launch({ name: 'late' });
});

describe('a hook', () => {
  test.beforeEach(async ({ launch }) => {
    globalThis.contextCreateFromHook = await launch({ name: 'from-hook' });
  });

  test('uses the context its hook made', async ({ app }) => {
    await app.open();
    await globalThis.contextCreateFromHook.screen.navigate('/from-the-hook');
  });
});
`;

const UNSUPPORTED = `import { test } from 'e2e';

test('asks an engine that hosts one context', async ({ app, launch }) => {
  await app.open();
  try {
    await launch({ name: 'reviewer' });
  } catch (cause) {
    globalThis.contextCreateUnsupported = cause.code + ': ' + cause.message;
    throw cause;
  }
});
`;

const scene: NonNullable<FakeEngineBehavior['scene']> = () => {
  const counter = { id: 'counter', role: 'status' as const, name: 'Count', text: '0' };
  return [
    counter,
    {
      id: 'increment', role: 'button' as const, name: 'Increment',
      on(action) {
        if (action.kind === 'tap') counter.text = String(Number(counter.text) + 1);
      },
    },
  ];
};

/** Taps Increment once, unless a replay already did. */
function incrementExecutor(calls: { count: number }): StepExecutor {
  return {
    name: 'increment-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      calls.count += 1;
      if ((context.replayedPrefix?.replayedActions.length ?? 0) === 0) {
        const observation = await context.observe();
        await context.actions.tap({ id: nodeIdFor(observation.text, /button "Increment"/) });
      }
      return { status: 'passed' as const, summary: 'incremented' };
    },
  };
}

interface Globals {
  contextCreateFacts?: { name: string; target: string; own: string };
  contextCreateClosed?: { after: string };
  contextCreateRefused?: Record<string, string>;
  contextCreateUnsupported?: string;
}
const globals = globalThis as Globals;

describe('launch() inside a test', { timeout: 120_000 }, () => {
  let outcome: RunOutcome;
  let replayed: RunOutcome;
  let project: FixtureProject;
  let fake: FakeEngineHandle;
  let statsOfFirstRun: ReturnType<FakeEngineHandle['stats']>;
  /** The handles the first run restored a saved session on. */
  let restoredOnFirstRun: readonly number[];
  const calls = { count: 0 };
  let callsOfFirstRun = 0;
  let videosOnDisk: readonly string[] = [];

  beforeAll(async () => {
    fake = createFakeEngine({ video: true, storage: true, scene });
    project = createProject({ 'tests/auth.setup.e2e.ts': SETUP, 'tests/contexts.e2e.ts': SUITE });
    const config = engineConfig(fake.engine, {
      video: 'on', actionTimeout: 300, assertionTimeout: 300, cleanupTimeout: 2_000,
      agents: { default: { executor: incrementExecutor(calls) } }, cache: 'read-write',
    });
    outcome = await runExisting(project, { config });
    statsOfFirstRun = fake.stats();
    restoredOnFirstRun = fake.operations.filter((operation) => operation.method === 'storage.set').map((operation) => operation.handle);
    callsOfFirstRun = calls.count;
    // Read before the second run replaces the results directory.
    videosOnDisk = attemptOf('two users drive the app').artifacts.flatMap((artifact) => (artifact.kind === 'video' && artifact.path !== undefined && existsSync(path.join(results(), artifact.path)) ? [artifact.path] : []));
    replayed = await runExisting(project, { config, runOptions: { grep: [/both users ask the agent/] } });
  }, 120_000);

  afterAll(() => project?.cleanup());

  const attemptOf = (title: string, of: RunOutcome = outcome) => resultByTitle(of, title).attempts[0]!;
  const results = () => path.join(project.dir, '.e2e', 'results');

  it('records the made context\'s steps in the test\'s record, under its name and in the order they began', () => {
    const attempt = attemptOf('two users drive the app');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(attempt.steps.map((step) => [step.actor, step.api, step.status])).toEqual([
      [undefined, 'app.open', 'passed'],
      ['reviewer', 'screen.navigate', 'passed'],
      [undefined, 'locator.tap', 'passed'],
      ['reviewer', 'expect.toHaveText', 'passed'],
      ['reviewer', 'locator.tap', 'passed'],
      ['reviewer', 'locator.tap', 'passed'],
      [undefined, 'expect.toHaveText', 'passed'],
      ['reviewer', 'expect.toHaveText', 'passed'],
    ]);
    expect(attempt.steps.map((step) => step.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(attempt.steps[1]!.source?.file).toBe('tests/contexts.e2e.ts');
    assertValidReport(outcome.report);
  });

  it('names the made context, on the test\'s target, beside the default one', () => {
    expect(globals.contextCreateFacts).toEqual({ name: 'reviewer', target: 'fake', own: 'default' });
  });

  it('runs the setup tests of the sessions the test lists, and no other', () => {
    expect(resultByTitle(outcome, 'signs the author in').status).toBe('passed');
    expect(resultByTitle(outcome, 'signs the reviewer in').status).toBe('passed');
    expect(outcome.results.find((result) => result.test.title === 'signs a stranger in')?.status).not.toBe('passed');
  });

  it('starts the made context from its saved session, on a handle of its own', () => {
    // The test's own context restores the author, the made one the reviewer: two handles, one restore each.
    expect(restoredOnFirstRun).toHaveLength(2);
    expect(new Set(restoredOnFirstRun).size).toBe(2);
    expect(fake.restoredStates).toHaveLength(2);
  });

  it('opens each handle under an attempt id: the test\'s own its attempt\'s, a made context\'s one of its own', () => {
    const ids = fake.opens.map((open) => open.attemptId);
    expect(ids).toEqual(ids.map(() => expect.any(String)));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(attemptOf('two users drive the app').id);
  });

  it('keeps the made context\'s video among the test\'s artifacts, under its name', () => {
    const videos = attemptOf('two users drive the app').artifacts.filter((artifact) => artifact.kind === 'video');
    expect(videos.map((video) => video.actor)).toEqual([undefined, 'reviewer']);
    expect(videos[1]!.path).toMatch(/video\/reviewer\.webm$/);
    expect(videosOnDisk).toContain(videos[1]!.path);
  });

  it('closes every context a test made, whether the test closed it or not', () => {
    expect(statsOfFirstRun.closes).toBe(statsOfFirstRun.opens);
    expect(statsOfFirstRun.disposes).toBe(statsOfFirstRun.starts);
  });

  it('keeps a closed context name reserved for the attempt', () => {
    const attempt = attemptOf('closes a context early and reserves the name');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(globals.contextCreateClosed?.after).toMatch(/^CANCELLED: .*context "guest" is closed/);
    expect(attempt.steps.filter((step) => step.actor === 'guest').map((step) => [step.label, step.status])).toEqual([['/first', 'passed'], ['/after-close', 'cancelled']]);
    const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video' && artifact.actor === 'guest');
    expect(videos.map((video) => path.basename(video.path!))).toEqual(['guest.webm']);
  });

  it('reports the steps of two peers in order', () => {
    const attempt = attemptOf('opens two peers');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(attempt.steps.map((step) => [step.actor, step.label])).toEqual([[undefined, ''], ['third', '/third'], ['second', '/second']]);
  });

  it('refuses a bad name, a name taken, a session the test does not list, and closing the default context', () => {
    expect(attemptOf('refuses invalid launches').status, JSON.stringify(attemptOf('refuses invalid launches').error)).toBe('passed');
    const refused = globals.contextCreateRefused!;
    expect(refused['named']).toBe('Context-1');
    expect(refused['missing']).toMatch(/^INVALID_ARGUMENT:/);
    for (const key of ['blank', 'path', 'unnamed']) expect(refused[key], key).toMatch(/^INVALID_ARGUMENT: launch\(\) needs a name/);
    expect(refused['own']).toMatch(/^INVALID_ARGUMENT: .*"default": that is the test's own/);
    expect(refused['ownCase']).toMatch(/^INVALID_ARGUMENT: .*"Default": that is the test's own/);
    expect(refused['twice']).toMatch(/^INVALID_ARGUMENT: .*already used the name "open"/);
    // Two names that differ only in case would share a video file and a screenshot name.
    expect(refused['otherCase']).toMatch(/^INVALID_ARGUMENT: .*already used the name "OPEN"/);
    expect(refused['video']).toMatch(/^INVALID_ARGUMENT: .*"Video": the test's own video is called that/);
    // A later part of a video is `<key>~part<n>`, which no name can be.
    expect(refused['part']).toBe('made');
    expect(refused['fromMade']).toBe('undefined');
    expect(refused['extra']).toMatch(/^INVALID_ARGUMENT: .*sesion/);
    for (const key of ['both', 'badStorage', 'badSignal']) expect(refused[key], key).toMatch(/^INVALID_ARGUMENT:/);
    expect(refused['cancelled']).toMatch(/^INVALID_ARGUMENT:/);
    expect(refused['unlisted']).toMatch(/^INVALID_CONFIG: .*session: "stranger".*does not list.*add sessions: \["stranger"\] to the test's options/s);
    expect(refused['closeOwn']).toMatch(/^INVALID_ARGUMENT: context\.close\(\) closes a context that launch\(\) made/);
  });

  it('fails the test with the made context\'s failure, under its name', () => {
    const attempt = attemptOf('fails on the made context');
    expect(attempt.status).toBe('failed');
    expect(attempt.steps.at(-1)).toMatchObject({ actor: 'reviewer', api: 'locator.tap', status: 'failed' });
  });

  it('fails a test that never awaited launch(), and leaves nothing open', () => {
    const attempt = attemptOf('never awaits the context it makes');
    expect(attempt.status).toBe('failed');
    expect(attempt.error).toMatchObject({ code: 'STEP_NOT_AWAITED' });
    expect(attempt.error?.message).toContain('launch()');
  });

  it('gives a test the context its beforeEach made', () => {
    const attempt = attemptOf('uses the context its hook made');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(attempt.steps.map((step) => [step.actor, step.label])).toEqual([[undefined, ''], ['from-hook', '/from-the-hook']]);
  });

  it('runs the made context\'s agent with the test\'s agent, and records each context\'s steps apart', () => {
    const attempt = attemptOf('both users ask the agent the same thing');
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    const acts = attempt.steps.filter((step) => step.api === 'agent.act');
    expect(acts.map((step) => [step.actor, step.agent, step.cache?.mode, step.cache?.write])).toEqual([
      [undefined, 'default', 'missed', 'saved'],
      ['reviewer', 'default', 'missed', 'saved'],
      ['reviewer', 'default', 'missed', 'saved'],
    ]);
    expect(callsOfFirstRun).toBe(3);
    const recorded = readEntries(project).map(({ entry }) => entry.payload.recordedFor);
    expect(recorded.map((step) => [step?.actor, step?.callIndex]).toSorted()).toEqual([['reviewer', 0], ['reviewer', 1], [undefined, 0]].toSorted());
  });

  it('replays each context\'s recordings on the next run, with no executor call', () => {
    const attempt = attemptOf('both users ask the agent the same thing', replayed);
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    const acts = attempt.steps.filter((step) => step.api === 'agent.act');
    expect(acts.map((step) => [step.actor, step.cache?.mode])).toEqual([[undefined, 'self-finalized'], ['reviewer', 'self-finalized'], ['reviewer', 'self-finalized']]);
    expect(calls.count).toBe(callsOfFirstRun);
  });
});

const OWN_CHECKS = `import { test, expect } from 'e2e';

test('only the made context checks what its agent did', async ({ launch }) => {
  const reviewer = await launch({ name: 'reviewer' });
  await reviewer.screen.navigate('/');
  await reviewer.agent.act('increment the counter');
  await expect(reviewer.screen.getByRole('status', 'Count')).toHaveText('1');
});

test('nothing checks what the made context\\'s agent did', async ({ launch }) => {
  const reviewer = await launch({ name: 'reviewer' });
  await reviewer.screen.navigate('/');
  await reviewer.agent.act('increment the counter');
});

test('opens two named clients in sequence', async ({ launch }) => {
  const first = await launch({ name: 'Guest' });
  await first.screen.navigate('/');
  await first.agent.act('increment the counter');
  await expect(first.screen.getByRole('status', 'Count')).toHaveText('1');
  await first.close();
  const again = await launch({ name: 'visitor' });
  await again.screen.navigate('/');
  await again.agent.act('increment the counter');
  await expect(again.screen.getByRole('status', 'Count')).toHaveText('1');
});
`;

describe('a launched context\'s checks', { timeout: 60_000 }, () => {
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    const fake = createFakeEngine({ video: true, scene });
    project = createProject({ 'tests/own.e2e.ts': OWN_CHECKS });
    outcome = await runExisting(project, {
      config: engineConfig(fake.engine, { video: 'on', actionTimeout: 300, assertionTimeout: 300, agents: { default: { executor: incrementExecutor({ count: 0 }) } }, cache: 'read-write' }),
    });
  }, 60_000);

  afterAll(() => project?.cleanup());

  const actsOf = (title: string) => {
    const attempt = resultByTitle(outcome, title).attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    return attempt.steps.filter((step) => step.api === 'agent.act').map((step) => [step.actor, step.cache?.write]);
  };

  it('saves a recording that only a check of the made context confirmed, and none that nothing confirmed', () => {
    expect(actsOf('only the made context checks what its agent did')).toEqual([['reviewer', 'saved']]);
    expect(actsOf('nothing checks what the made context\'s agent did')).toEqual([['reviewer', 'unconfirmed']]);
  });

  it('keeps the recordings and videos of sequential clients separate', () => {
    const title = 'opens two named clients in sequence';
    expect(actsOf(title)).toEqual([['Guest', 'saved'], ['visitor', 'saved']]);
    const recorded = readEntries(project).map(({ entry }) => entry.payload.recordedFor);
    expect(recorded.map((step) => [step?.actor, step?.callIndex]).toSorted()).toEqual([['Guest', 0], ['visitor', 0], ['reviewer', 0]].toSorted());
    const videos = resultByTitle(outcome, title).attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'video' && artifact.actor !== undefined);
    expect(videos.map((video) => [video.actor, path.basename(video.path!)])).toEqual([['Guest', 'Guest.webm'], ['visitor', 'visitor.webm']]);
  });
});

it('restores a storage Blob on a test context', async () => {
  const fake = createFakeEngine({ storage: true, scene });
  const suite = `import { test } from 'e2e';

test('restores a blob', async ({ launch }) => {
  const other = await launch({ name: 'guest', storage: new Blob(['signed-in']) });
  await other.app.open();
});
`;
  const { outcome, project } = await runProject({ 'tests/one.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'restores a blob').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(await fake.restoredStates[0]?.data.text()).toBe('signed-in');
  } finally {
    project.cleanup();
  }
}, 60_000);

const CANCELLED = `import { test } from 'e2e';

test('never awaits the context it makes', async ({ app, launch }) => {
  await app.open();
  launch({ name: 'late' });
  // Long enough for the context's engine to have begun starting.
  await new Promise((resolve) => setTimeout(resolve, 100));
});

test('runs next', async ({ app }) => {
  await app.open();
});
`;

describe('a launch() the test left in flight', { timeout: 60_000 }, () => {
  it('has closed what it opened before the next test starts', async () => {
    const fake = createFakeEngine({
      scene,
      // The made context's handle is still opening when the body ends, and ignores the cancellation, as a browser launch does.
      onOpen: async (_options, index) => {
        if (index === 1) await new Promise((resolve) => setTimeout(resolve, 400));
      },
    });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': CANCELLED }, { config: engineConfig(fake.engine, { cleanupTimeout: 5_000 }) });
    try {
      const failed = resultByTitle(outcome, 'never awaits the context it makes').attempts[0]!;
      expect(failed.error).toMatchObject({ code: 'STEP_NOT_AWAITED' });
      expect(failed.cleanup).toBe('complete');
      expect(resultByTitle(outcome, 'runs next').status).toBe('passed');
      // The test's handle and the context's both open and close, and only then the next test opens its own.
      expect(fake.events.slice(0, 5).toSorted()).toEqual(['close:0', 'close:1', 'open:0', 'open:1', 'start']);
      expect(fake.events.indexOf('open:1')).toBeLessThan(fake.events.indexOf('close:1'));
      expect(fake.events.slice(5)).toEqual(['open:2', 'close:2', 'dispose']);
    } finally {
      project.cleanup();
    }
  });
});

const DOWNLOADS = `import { test } from 'e2e';

test('keeps what the made context downloaded', async ({ launch }) => {
  const other = await launch({ name: 'other' });
  await other.screen.navigate('/');
  globalThis.emitContextDownload();
  await other.close();
});
`;

describe('a download in a made context', { timeout: 60_000 }, () => {
  it('is kept among the test\'s artifacts after the context closed, under its name', async () => {
    const fake = createFakeEngine({ scene });
    (globalThis as { emitContextDownload?: () => void }).emitContextDownload = () => {
      fake.emit(1, { type: 'download', data: new Blob(['report body']), suggestedFilename: 'report.txt' });
    };
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': DOWNLOADS }, { config: engineConfig(fake.engine) });
    try {
      const attempt = resultByTitle(outcome, 'keeps what the made context downloaded').attempts[0]!;
      expect(attempt.error).toBeUndefined();
      const downloads = attempt.artifacts.filter((artifact) => artifact.kind === 'download');
      expect(downloads.map((download) => [download.actor, download.path?.split('/').slice(-2).join('/')])).toEqual([['other', 'downloads/other-001.txt']]);
      expect(readFileSync(path.join(project.dir, '.e2e', 'results', downloads[0]!.path!), 'utf8')).toBe('report body');
    } finally {
      delete (globalThis as { emitContextDownload?: () => void }).emitContextDownload;
      project.cleanup();
    }
  });
});

describe('launch() on an engine with no room for another handle', { timeout: 60_000 }, () => {
  it('fails with the engine\'s own error, as the engine worded it', async () => {
    const fake = createFakeEngine({ scene, maxHandles: 1 });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': UNSUPPORTED }, { config: engineConfig(fake.engine) });
    try {
      expect(resultByTitle(outcome, 'asks an engine that hosts one context').status).toBe('failed');
      expect(globals.contextCreateUnsupported).toBe('UNSUPPORTED_CAPABILITY: the fake engine holds at most 1 handles at once');
    } finally {
      project.cleanup();
    }
  });
});

const RECORDED = `import { test } from 'e2e';

test('records a span in a made context', { video: 'off' }, async ({ app, launch }) => {
  await app.open();
  const guest = await launch({ name: 'guest' });
  await guest.screen.navigate('/guest');
  await guest.screen.startRecording({ name: 'checkout' });
  await guest.screen.stopRecording();
  await guest.close();
});
`;

describe('screen.startRecording in a made context', { timeout: 60_000 }, () => {
  it('keeps the recording among the test\'s artifacts after the context closed, with the test\'s video off', async () => {
    const fake = createFakeEngine({ video: true, scene });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': RECORDED }, { config: engineConfig(fake.engine) });
    try {
      const attempt = resultByTitle(outcome, 'records a span in a made context').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
      expect(videos.map((video) => [video.actor, video.path?.split('/').slice(-2).join('/')])).toEqual([['guest', 'recordings/guest-001-checkout.webm']]);
      expect(existsSync(path.join(project.dir, '.e2e', 'results', videos[0]!.path!))).toBe(true);
      const stopped = attempt.steps.find((step) => step.api === 'screen.stopRecording');
      expect(stopped?.artifacts).toEqual([videos[0]!.id]);
    } finally {
      project.cleanup();
    }
  });

  it('keeps a hosted segment of the recording as a link beside its file, with the test\'s video off', async () => {
    const fake = createFakeEngine({ video: true, videoLinks: ['https://videos.example.com/guest/1.mp4'], scene });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': RECORDED }, { config: engineConfig(fake.engine) });
    try {
      const attempt = resultByTitle(outcome, 'records a span in a made context').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
      expect(videos.map((video) => [video.actor, video.url ?? video.path?.split('/').slice(-2).join('/')])).toEqual([
        ['guest', 'https://videos.example.com/guest/1.mp4'],
        ['guest', 'recordings/guest-001-checkout-part2.webm'],
      ]);
      const [link] = videos;
      expect(link).toMatchObject({ mediaType: 'video/mp4', redaction: 'incomplete' });
      expect(link!.startedAt).toBe(videos[1]!.startedAt);
      const stopped = attempt.steps.find((step) => step.api === 'screen.stopRecording');
      expect(stopped?.actor).toBe('guest');
      expect(stopped?.artifacts).toEqual(videos.map((video) => video.id));
      expect(link!.producer).toEqual({ kind: 'step', stepId: stopped!.id });
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });
});

const RETRIED = `import { test, expect } from 'e2e';

test('makes a context again after its first opening failed', async ({ launch }) => {
  let alice;
  try {
    alice = await launch({ name: 'alice' });
  } catch (cause) {
    globalThis.contextCreateRetried = cause.message;
    alice = await launch({ name: 'alice' });
  }
  await alice.screen.navigate('/');
  await alice.agent.act('increment the counter');
  await expect(alice.screen.getByRole('status', 'Count')).toHaveText('1');
});
`;

describe('a launch() made again after it failed to open', { timeout: 60_000 }, () => {
  it('keys the context that opened as the first of its name: its recordings and its video', async () => {
    const fake = createFakeEngine({
      video: true, scene,
      // The test's own handle opens, the first context's does not, the second's does.
      onOpen: (_options, index) => {
        if (index === 1) throw new Error('the browser did not start');
      },
    });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': RETRIED }, {
      config: engineConfig(fake.engine, { video: 'on', actionTimeout: 300, assertionTimeout: 300, agents: { default: { executor: incrementExecutor({ count: 0 }) } }, cache: 'read-write' }),
    });
    try {
      const attempt = resultByTitle(outcome, 'makes a context again after its first opening failed').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect((globalThis as { contextCreateRetried?: string }).contextCreateRetried).toContain('the browser did not start');
      expect(readEntries(project).map(({ entry }) => entry.payload.recordedFor?.actor)).toEqual(['alice']);
      expect(attempt.artifacts.flatMap((artifact) => (artifact.kind === 'video' && artifact.actor !== undefined ? [path.basename(artifact.path!)] : []))).toEqual(['alice.webm']);
    } finally {
      project.cleanup();
    }
  });
});

const NEVER_AWAITED = `import { test } from 'e2e';

// Long enough for the opening to have failed while the body still runs.
const later = () => new Promise((resolve) => setTimeout(resolve, 300));

test('never awaits a context that fails to open', async ({ app, launch }) => {
  await app.open();
  launch({ name: 'late' });
  await later();
});
`;

describe('an opening the test never awaited, which rejects while the test runs', { timeout: 60_000 }, () => {
  it('fails the test with what the opening rejected with', async () => {
    const fake = createFakeEngine({
      scene,
      // The first test's own handle opens, the context it made does not.
      onOpen: (_options, index) => {
        if (index === 1) throw new Error('the context did not start');
      },
    });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': NEVER_AWAITED }, { config: engineConfig(fake.engine, { cleanupTimeout: 5_000 }) });
    try {
      const failed = (title: string) => {
        const attempt = resultByTitle(outcome, title).attempts[0]!;
        return [attempt.status, attempt.error?.message];
      };
      expect(failed('never awaits a context that fails to open')).toEqual(['failed', expect.stringContaining('the context did not start')]);
    } finally {
      project.cleanup();
    }
  });
});

const FAILED_SETUP = `import { test } from 'e2e';

test.setup('signs the reviewer in', { sessions: ['reviewer'] }, async () => {
  throw new Error('the sign-in page is down');
});

test('needs the reviewer for a second context', { sessions: ['reviewer'] }, async ({ launch }) => {
  await launch({ name: 'reviewer', session: 'reviewer' });
});
`;

describe('a test that lists a session whose setup failed', { timeout: 60_000 }, () => {
  it('is skipped as one that starts from that session is', async () => {
    const fake = createFakeEngine({ storage: true, scene });
    const { outcome, project } = await runProject({ 'tests/one.e2e.ts': FAILED_SETUP }, { config: engineConfig(fake.engine) });
    try {
      const result = resultByTitle(outcome, 'needs the reviewer for a second context');
      expect(result.status).toBe('skipped');
      expect(result.skip).toMatchObject({ cause: 'setup-failed', reason: 'setup for session "reviewer" failed' });
      // Nothing restored a session or made a context: no handle beyond the setup test's own.
      expect(fake.restoredStates).toHaveLength(0);
      expect(fake.stats().opens).toBeLessThanOrEqual(1);
    } finally {
      project.cleanup();
    }
  });
});

const SCREENSHOTS = `import { test, expect } from 'e2e';

test('Both users see the counter', async ({ screen, launch }) => {
  const reviewer = await launch({ name: 'Reviewer' });
  await screen.navigate('/');
  await reviewer.screen.navigate('/');
  await expect(screen).toHaveScreenshot({ timeout: 1000 });
  await expect(reviewer.screen).toHaveScreenshot({ timeout: 1000 });
  await expect(reviewer.screen).toHaveScreenshot({ timeout: 1000 });
  await expect(reviewer.screen).toHaveScreenshot('reviewer-home.png', { timeout: 1000 });
  await reviewer.close();
  const again = await launch({ name: 'visitor' });
  await again.screen.navigate('/');
  await expect(again.screen).toHaveScreenshot({ timeout: 1000 });
});
`;

describe('toHaveScreenshot on a made context', { timeout: 60_000 }, () => {
  it('keeps its screenshots beside the test file, the unnamed ones under the context\'s name', async () => {
    const [width, height] = [1280, 720];
    const data = new Uint8Array(encodeSync({ width, height, data: new Uint8Array(width * height * 4).fill(255) }, { format: 'png' }));
    const fake = createFakeEngine({ platform: 'web', scene, pixels: () => ({ pixels: { data, mediaType: 'image/png', scale: 1 } }) });
    const { outcome, project } = await runProject(
      { 'tests/shots.e2e.ts': SCREENSHOTS },
      { appUrl: FAKE_APP_URL, config: { targets: [{ name: 'fake', engine: fake.engine, app: FAKE_APP }] }, runOptions: { updateSnapshots: true } },
    );
    try {
      const attempt = resultByTitle(outcome, 'Both users see the counter').attempts[0]!;
      expect(attempt.error).toBeUndefined();
      expect(attempt.status).toBe('passed');
      const suffix = `-fake-${process.platform}.png`;
      expect(readdirSync(path.join(project.dir, 'tests', 'shots.e2e.ts-snapshots')).toSorted()).toEqual([
        `both-users-see-the-counter--reviewer-1${suffix}`,
        `both-users-see-the-counter--reviewer-2${suffix}`,
        // Each name starts from 1.
        `both-users-see-the-counter--visitor-1${suffix}`,
        `both-users-see-the-counter-1${suffix}`,
        `reviewer-home${suffix}`,
      ]);
      expect(attempt.steps.filter((step) => step.api === 'expect.toHaveScreenshot').map((step) => step.actor)).toEqual([undefined, 'Reviewer', 'Reviewer', 'Reviewer', 'visitor']);
    } finally {
      project.cleanup();
    }
  });
});

it('uses a named client error after the last step for retries and video retention', async () => {
  let reported = false;
  const fake = createFakeEngine({
    video: true,
    onFlush(index, open) {
      if (index !== 1 || reported) return;
      reported = true;
      open.onEvent?.({ type: 'error', error: new TestError('ASSERTION_FAILED', 'late route failure') });
    },
  });
  const { outcome, project } = await runProject({
    'tests/late.e2e.ts': `import { test } from 'e2e';
test('late callback', async ({ launch }) => {
  const bob = await launch({ name: 'bob' });
  await bob.screen.navigate('/');
});`,
  }, { config: engineConfig(fake.engine, { retries: 1, video: 'retain-on-failure' }) });
  try {
    const { attempts } = resultByTitle(outcome, 'late callback');
    expect(attempts.map((attempt) => attempt.status)).toEqual(['failed', 'passed']);
    expect(attempts[0]).toMatchObject({ cleanup: 'complete', error: { phase: 'body', message: 'late route failure' } });
    expect(attempts[0]!.artifacts).toContainEqual(expect.objectContaining({ kind: 'video', actor: 'bob' }));
    expect(attempts[1]!.artifacts.some((artifact) => artifact.kind === 'video')).toBe(false);
  } finally {
    project.cleanup();
  }
});

it('redacts secrets in client names before emitting notices', async () => {
  const notices: string[] = [];
  const fake = createFakeEngine({
    onOpen(open, index) {
      if (index === 1) open.onEvent?.({ type: 'notice', message: 'leased a browser' });
    },
  });
  const { outcome, project } = await runProject({
    'tests/name.e2e.ts': `import { test } from 'e2e';
test('named client', async ({ launch }) => { await launch({ name: 'client-code1234' }); });`,
  }, {
    config: engineConfig(fake.engine, { secrets: { CODE: 'code1234' } }),
    runOptions: { onEvent(event) { if (event.type === 'notice') notices.push(event.message); } },
  });
  try {
    expect(outcome.exitCode).toBe(0);
    expect(notices.join('\n')).not.toContain('code1234');
    expect(notices).toContainEqual(expect.stringContaining('context "client-<secret:CODE>": leased a browser'));
  } finally {
    project.cleanup();
  }
});

it('labels handle notices on shared and independent workers and keeps cross-target artifacts', async () => {
  const notices: string[] = [];
  const site = createFakeEngine({
    onOpen(open, index) { open.onEvent?.({ type: 'notice', message: 'site-' + index }); },
  });
  const phone = createFakeEngine({
    platform: 'ios', device: true, artifacts: true, video: true,
    onOpen(open) {
      open.onEvent?.({ type: 'notice', message: 'phone opened' });
      open.onEvent?.({ type: 'download', data: new Blob(['phone report']), suggestedFilename: 'report.txt' });
    },
  });
  const { outcome, project } = await runProject({
    'tests/clients.e2e.ts': `import { test } from 'e2e';
test('named clients', async ({ launch }) => {
  await launch({ name: 'bob' });
  const buyer = await launch({ name: 'buyer', target: 'phone' });
  await buyer.app.open();
  await buyer.screen.screenshot('receipt');
});`,
  }, {
    config: { video: 'on', targets: [
      { name: 'site', engine: site.engine, app: FAKE_APP },
      { name: 'phone', engine: phone.engine, app: { bundleId: 'com.example.shop' } },
    ] },
    runOptions: { targetIds: ['site'], onEvent(event) { if (event.type === 'notice') notices.push(event.message); } },
  });
  try {
    const attempt = resultByTitle(outcome, 'named clients').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    const files = attempt.artifacts.filter((item) => item.actor === 'buyer').map((item) => item.path!);
    expect(files.map((file) => file.split('/').slice(-2).join('/')).toSorted()).toEqual([
      'downloads/buyer-001.txt', 'screenshots/buyer-001-receipt.png', 'video/buyer.webm',
    ]);
    for (const file of files) expect(existsSync(path.join(project.dir, '.e2e', 'results', file))).toBe(true);
    expect(notices).toContainEqual(expect.stringMatching(/context "bob": site-1$/));
    expect(notices).toContainEqual(expect.stringMatching(/context "buyer": phone opened$/));
    assertValidReport(outcome.report);
  } finally {
    project.cleanup();
  }
});

it('records and replays under the launched target even when a conditional peer disappears', async () => {
  const web = createFakeEngine({ platform: 'web', scene });
  const mobile = createFakeEngine({ platform: 'ios', device: true, scene, preparedWorkers: 1 });
  const calls = { count: 0 };
  const config = {
    targets: [
      { name: 'site', engine: web.engine, app: FAKE_APP },
      { name: 'phone', engine: mobile.engine, app: { bundleId: 'com.example.app' } },
    ],
    agents: { default: { executor: incrementExecutor(calls) } },
    cache: 'read-write' as const,
  };
  const suite = `import { test, expect } from 'e2e';

test('approves on mobile', async ({ context, launch }) => {
  if (globalThis.includeVisitor) await launch({ name: 'visitor' });
  const buyer = await launch({ name: 'buyer', target: 'phone' });
  expect(context.target).toBe('site');
  expect(buyer.target).toBe('phone');
  expect(buyer.platform).toBe('ios');
  await buyer.app.open();
  await buyer.agent.act('increment the counter');
  await expect(buyer.screen.getByRole('status', 'Count')).toHaveText('1');
});`;
  const project = createProject({ 'tests/cross.e2e.ts': suite });
  const flags = globalThis as { includeVisitor?: boolean };
  try {
    for (const strictCache of [false, true]) {
      flags.includeVisitor = !strictCache;
      const result = await runExisting(project, { config, runOptions: { targetIds: ['site'], strictCache } });
      const attempt = resultByTitle(result, 'approves on mobile').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect(attempt.steps.find((step) => step.api === 'agent.act')?.actor).toBe('buyer');
      expect(calls.count).toBe(1);
      assertValidReport(result.report);
    }
    expect(readEntries(project).map(({ entry }) => entry.payload.recordedFor)).toMatchObject([{ actor: 'buyer', targetId: 'phone' }]);
    expect(mobile.stats()).toMatchObject({ starts: 2, opens: 2, closes: 2, disposes: 2 });
    expect(mobile.events.at(-1)).toBe('prepare.dispose');
    expect(web.stats()).toMatchObject({ starts: 2, opens: 3, closes: 3 });
  } finally {
    delete flags.includeVisitor;
    project.cleanup();
  }
}, 60_000);

it('rejects concurrent duplicate names, unknown targets, foreign sessions and unsupported options before provisioning', async () => {
  const site = createFakeEngine({ storage: true, scene });
  const other = createFakeEngine({ storage: true, scene, preparedWorkers: 1 });
  const suite = `import { test, expect } from 'e2e';
test('invalid launches', { sessions: ['author'] }, async ({ launch }) => {
  const first = launch({ name: 'Alice' });
  for (const [options, code] of [
    [{ name: 'alice' }, 'INVALID_ARGUMENT'],
    [{ name: 'buyer', target: 'missing' }, 'UNKNOWN_TARGET'],
    [{ name: 'buyer', target: 'other', session: 'author' }, 'UNSUPPORTED_CAPABILITY'],
    [{ name: 'buyer', target: 'other', options: { unknown: true } }, 'UNSUPPORTED_CAPABILITY'],
  ]) {
    let error;
    try { await launch(options); } catch (cause) { error = cause.code; }
    expect(error).toBe(code);
  }
  await first;
});`;
  const { outcome, project } = await runProject({ 'tests/cross.e2e.ts': suite, 'tests/auth.setup.e2e.ts': SETUP }, {
    config: { targets: [{ name: 'site', engine: site.engine, app: FAKE_APP }, { name: 'other', engine: other.engine, app: FAKE_APP }] },
    runOptions: { targetIds: ['site'] },
  });
  try {
    const attempt = resultByTitle(outcome, 'invalid launches').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(other.events).toEqual([]);
  } finally {
    project.cleanup();
  }
}, 60_000);

it('passes reservations into a launch with overrides in an in-process run', async () => {
  const seen: (readonly string[])[] = [];
  const starts: (readonly string[])[] = [];
  const site = createFakeEngine({
    onStart: ({ reservedResources }) => { starts.push(reservedResources ?? []); },
  });
  const phoneStarts: (readonly string[])[] = [];
  const fake = createFakeEngine({
    onStart: ({ reservedResources }) => { phoneStarts.push(reservedResources ?? []); },
  });
  const destination = defineEngine({
    ...fake.engine,
    async prepare({ reservedResources }) {
      if (reservedResources !== undefined) seen.push(reservedResources);
      return { reservedResources: [reservedResources === undefined ? 'slot-1' : 'slot-2'] };
    },
  });
  const phone = defineEngine({ ...destination, forLaunch: () => ({ engine: destination, replayKey: 'chosen' }) });
  const { outcome, project } = await runProject({
    'tests/launch.e2e.ts': `import { test } from 'e2e';
test('web', { targets: ['site'] }, async ({ launch }) => {
  await launch({ name: 'buyer', target: 'phone', options: { device: 'chosen' } });
});
test('mobile', { targets: ['phone'] }, async ({ app }) => { await app.open(); });`,
  }, { config: { targets: [
    { name: 'site', engine: site.engine, app: FAKE_APP },
    { name: 'phone', engine: phone, app: FAKE_APP },
  ] } });
  try {
    expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
    expect(seen).toEqual([['slot-1']]);
    expect(starts).toEqual([['slot-1']]);
    expect(phoneStarts).toHaveLength(2);
    expect(phoneStarts).toContainEqual(['slot-1', 'slot-2']);
  } finally {
    project.cleanup();
  }
});

it('keeps replay entries apart by parent target and effective launch options', async () => {
  const site = createFakeEngine({ platform: 'web', scene });
  const peer = createFakeEngine({ platform: 'web', scene });
  const destination: typeof peer.engine = defineEngine({
    ...peer.engine,
    forLaunch: ({ width }: { width: number }) => ({ engine: width === 0 ? destination : peer.engine, replayKey: String(width) }),
  });
  const calls = { count: 0 };
  const config = {
    targets: [
      { name: 'shop', engine: site.engine, app: FAKE_APP },
      { name: 'admin', engine: site.engine, app: FAKE_APP },
      { name: 'peer', engine: destination, app: FAKE_APP },
    ],
    agents: { default: { executor: incrementExecutor(calls) } },
    cache: 'read-write' as const,
  };
  const flags = globalThis as { launchWidth?: number };
  const project = createProject({ 'tests/cross.e2e.ts': `import { test, expect } from 'e2e';
test('acts on peer', async ({ launch }) => {
  const options = globalThis.launchWidth === undefined ? undefined : { width: globalThis.launchWidth };
  const peer = await launch({ name: 'buyer', target: 'peer', options });
  await peer.app.open();
  await peer.agent.act('increment the counter');
  await expect(peer.screen.getByRole('status', 'Count')).toHaveText('1');
});` });
  try {
    for (const strictCache of [false, true]) {
      for (const [parent, width] of [['shop', undefined], ['shop', 0], ['shop', 400], ['shop', 800], ['admin', 800]] as const) {
        if (width === undefined) delete flags.launchWidth;
        else flags.launchWidth = width;
        const result = await runExisting(project, { config, runOptions: { targetIds: [parent], strictCache } });
        const attempt = resultByTitle(result, 'acts on peer').attempts[0]!;
        expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      }
      expect(calls.count).toBe(4);
      expect(readEntries(project)).toHaveLength(4);
    }
  } finally {
    delete flags.launchWidth;
    project.cleanup();
  }
}, 60_000);

it('fails cleanup when a caught cross-target startup error also fails to release its resources', async () => {
  const phone = createFakeEngine({
    preparedWorkers: 1,
    onStart: () => { throw new Error('startup failed'); },
    onPrepareDispose: () => { throw new Error('could not release device'); },
  });
  const { outcome, project } = await runProject({
    'tests/start.e2e.ts': `import { test } from 'e2e';
test('caught startup', { targets: ['site'] }, async ({ launch }) => {
  try { await launch({ name: 'buyer', target: 'phone' }); } catch {}
});`,
  }, { runOptions: { targetIds: ['site'] }, config: { targets: [
    { name: 'site', engine: createFakeEngine().engine, app: FAKE_APP },
    { name: 'phone', engine: phone.engine, app: FAKE_APP },
  ] } });
  try {
    const attempt = resultByTitle(outcome, 'caught startup').attempts[0]!;
    expect(attempt.cleanup).toBe('failed');
    expect(JSON.stringify(attempt)).toContain('could not release device');
  } finally {
    project.cleanup();
  }
});

it('charges a failed handle cleanup to the test even when the launch error was caught', async () => {
  const fake = createFakeEngine({
    storage: true,
    onRestore: () => { throw new Error('restore failed'); },
    onClose: (index) => { if (index === 1) throw new Error('failed to close the new handle'); },
  });
  const { outcome, project } = await runProject({
    'tests/close.e2e.ts': `import { test } from 'e2e';
test('failed launch', async ({ context, launch }) => {
  const storage = await context.storage.get();
  try { await launch({ name: 'buyer', storage }); } catch {}
});`,
  }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'failed launch').attempts[0]!;
    expect(attempt.cleanup).toBe('failed');
    expect(JSON.stringify(attempt)).toContain('failed to close the new handle');
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2 });
  } finally {
    project.cleanup();
  }
});
