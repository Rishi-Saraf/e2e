/** Real-browser recording and replay of point taps, typed values, and navigation. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findNode } from '../helpers/executor-tree.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { createProject, resultByTitle, runExisting, webTarget, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import { readOnlyEntry } from '../helpers/trace-cache.ts';
import type { ExecutorNode, PointTapResult, StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';

const PIN_SUITE = `import { test, expect } from 'e2e';

test('picks the red pin', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('pick the red pin on the map');
  await expect(screen.getByRole('status')).toHaveText('red');
});
`;

/** Taps the red pin, drawn at CSS (300, 60) on a canvas the tree does not list. No model. */
function pinExecutor(record: { calls: number }): StepExecutor {
  return {
    name: 'pin-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      await context.observe();
      const tapped = await context.actions.tapAt({ x: 300, y: 60 });
      return { status: 'passed', summary: tapped.summary };
    },
  };
}

describe('trace cache: a bare-point tap replays like a coordinate-driven tool', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  const records: { calls: number }[] = [];

  const options = () => {
    const record = { calls: 0 };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        reporters: ['json'] as const,
        agents: { default: { executor: pinExecutor(record) } },
        cache: 'read-write' as const,
      },
    };
  };

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/pin.e2e.ts': PIN_SUITE });
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('records the point with its viewport and replays it zero-turn on the same-sized viewport', async () => {
    const first = await runExisting(project, options());
    expect(first.exitCode).toBe(0);
    const { entry } = readOnlyEntry(project);
    expect(entry.payload.actions).toEqual([
      { name: 'tapAt', summary: 'tap the point (300, 60)', point: { x: 300, y: 60 }, viewport: { width: 1280, height: 720 } },
    ]);
    expect(entry.payload.endAnchors).toContainEqual({ role: 'status', name: 'Hit', text: 'red' });

    const second = await runExisting(project, options());
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(0);
    const step = resultByTitle(second, 'picks the red pin').attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!;
    expect(step.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 1, totalActions: 1 });
    expect(step.events.filter((event) => event.kind === 'engine').map((event) => event.name)).toEqual(['tapAt']);
  }, 240_000);
});

const OFFER_SUITE = `import { test, expect } from 'e2e';

test('reserves offer A at a point', async ({ agent, screen }) => {
  await screen.navigate('/repeats?still=1');
  await agent.act('reserve offer A');
  await expect(screen.getByRole('status', { name: 'Picked' })).toHaveText('A');
});
`;

/** Taps the center of the "Reserve now" button in the Offer A row, found in the tree, as a bare point. No model. */
function offerPointExecutor(record: { calls: number }, results: PointTapResult[]): StepExecutor {
  return {
    name: 'offer-point-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      const { tree } = await context.observe({ tree: true });
      const flat = (node: ExecutorNode): ExecutorNode[] => [node, ...(node.children ?? []).flatMap(flat)];
      const nodes = flat(tree!);
      const row = nodes.findIndex((node) => node.text === 'Offer A' || node.name === 'Offer A');
      const { rect } = nodes.slice(row + 1).find((node) => node.role === 'button' && node.name === 'Reserve now')!;
      const tapped = await context.actions.tapAt({ x: rect!.x + rect!.width / 2, y: rect!.y + rect!.height / 2 });
      results.push(tapped);
      return { status: 'passed', summary: tapped.summary };
    },
  };
}

describe('trace cache: a point tap on a repeated control replays in its row', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  const records: { calls: number }[] = [];
  const results: PointTapResult[] = [];

  const options = () => {
    const record = { calls: 0 };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        reporters: ['json'] as const,
        agents: { default: { executor: offerPointExecutor(record, results) } },
        cache: 'read-write' as const,
      },
    };
  };

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/offer.e2e.ts': OFFER_SUITE });
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('names the control it tapped, records its row, and replays into that row after the rows reverse', async () => {
    const first = await runExisting(project, options());
    expect(first.exitCode).toBe(0);
    expect(results[0]?.target).toBeDefined();
    const { entry } = readOnlyEntry(project);
    expect(entry.payload.actions[0]).toMatchObject({ name: 'tapAt', within: { target: { role: 'button', name: 'Reserve now', within: 'Offer A' } } });

    // The `b` variant lists the offers C, B, A: the recorded point now sits in Offer C's row.
    app.setVariant('b');
    const second = await runExisting(project, options());
    app.setVariant(null);
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(0);
    const step = resultByTitle(second, 'reserves offer A at a point').attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!;
    expect(step.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 1, totalActions: 1 });
  }, 240_000);
});

const TODOS_SUITE = `import { test, expect } from 'e2e';

test('adds a todo', async ({ agent, screen }) => {
  await screen.navigate('/todos');
  await agent.act('add a todo for groceries');
  await expect(screen.getByRole('list', { name: 'Todos' })).toContainText('Buy milk');
});
`;

/**
 * Types a todo it composes itself, "Buy milk", then taps Add: the shape of a
 * model that made up the flow's data. The value is in neither the instruction
 * nor the params, so only the screen could make it look derived.
 */
function todoExecutor(record: { calls: number }): StepExecutor {
  return {
    name: 'todo-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      let observation = await context.observe();
      await context.actions.type({ id: nodeIdFor(observation.text, /textbox "New todo"/) }, 'Buy milk');
      await context.actions.tap({ id: nodeIdFor(observation.text, /button "Add"/) });
      observation = await context.observe();
      if (!/status "Result"[^\n]*text="added"/.test(observation.text)) {
        return { status: 'failed' as const, summary: 'the todo was not added' };
      }
      return { status: 'passed' as const, summary: 'the list shows Buy milk' };
    },
  };
}

describe('trace cache: a replayed typed value is the flow\'s data on an app that keeps state', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  const records: { calls: number }[] = [];

  const options = () => {
    const record = { calls: 0 };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        reporters: ['json'] as const,
        agents: { default: { executor: todoExecutor(record) } },
        cache: 'read-write' as const,
      },
    };
  };

  const cacheOf = (outcome: RunOutcome) =>
    resultByTitle(outcome, 'adds a todo').attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!;

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/todos.e2e.ts': TODOS_SUITE });
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('replays the typed value on the second and third run although the first run left it on screen', async () => {
    const first = await runExisting(project, options());
    expect(first.exitCode).toBe(0);
    const recorded = readOnlyEntry(project).entry.payload.actions;
    expect(recorded.map((action) => action.name)).toEqual(['type', 'tap']);
    expect(recorded[0]).toMatchObject({ name: 'type', value: 'Buy milk' });

    // The list now shows "Buy milk" before the step starts: the start-path
    // probe puts it among the texts the screen showed, where a live type of
    // the same value would count as read off the screen.
    for (const run of [2, 3]) {
      const outcome = await runExisting(project, options());
      expect(outcome.exitCode).toBe(0);
      expect(records.at(-1)!.calls, `run ${String(run)}`).toBe(0);
      const step = cacheOf(outcome);
      expect(step.cache, `run ${String(run)}`).toMatchObject({ mode: 'self-finalized', replayedActions: 2, totalActions: 2 });
      expect(step.metrics!.modelCalls).toBe(0);
      const restaged = readOnlyEntry(project).entry.payload.actions;
      expect(restaged, `run ${String(run)}`).toEqual(recorded);
    }
  }, 360_000);

  it('still records a gap when the executor itself types a value the screen shows', async () => {
    // A fresh project against the same app: no entry, so the executor runs
    // live and types "Buy milk" while the list already shows it.
    const fresh = createProject({ 'tests/todos.e2e.ts': TODOS_SUITE });
    try {
      const first = await runExisting(fresh, options());
      expect(first.exitCode).toBe(0);
      expect(records.at(-1)!.calls).toBe(1);
      const actions = readOnlyEntry(fresh).entry.payload.actions;
      expect(actions.map((action) => action.name)).toEqual(['tool']);
      expect(actions[0]).toEqual({ name: 'tool', summary: 'tool type (run-time value)', derived: 'whole-node' });

      const second = await runExisting(fresh, options());
      expect(second.exitCode).toBe(0);
      expect(records.at(-1)!.calls).toBe(1);
      expect(cacheOf(second).cache).toMatchObject({ mode: 'missed', reason: 'gap', totalActions: 1 });
    } finally {
      fresh.cleanup();
    }
  }, 240_000);
});

const ROW_FIELDS_SUITE = `import { test, expect } from 'e2e';

test('fills both row fields', async ({ agent, screen }) => {
  await screen.navigate('/row-fields');
  await agent.act('fill the two fields with short words of your choice');
  await expect(screen.getByRole('status')).toHaveText('one+two');
});
`;

/** Every node id whose observation line matches, in document order. */
function nodeIdsFor(observedText: string, pattern: RegExp): string[] {
  return observedText
    .split('\n')
    .filter((line) => pattern.test(line))
    .map((line) => /#(\S+)/.exec(line)?.[1])
    .filter((id): id is string => id !== undefined);
}

/**
 * Types "one" and "two" into the two unnamed textboxes: words the model
 * composed, which happen to appear inside the row labels beside the fields.
 * No model.
 */
function rowWordsExecutor(record: { calls: number }): StepExecutor {
  return {
    name: 'row-words-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      const observation = await context.observe();
      const [first, second] = nodeIdsFor(observation.text, /^\s*#\S+ textbox\b/);
      await context.actions.type({ id: first! }, 'one');
      await context.actions.type({ id: second! }, 'two');
      return { status: 'passed' as const, summary: 'filled both fields' };
    },
  };
}

describe('trace cache: a composed word that appears on screen is not a run-time value', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  const records: { calls: number }[] = [];

  const options = () => {
    const record = { calls: 0 };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        reporters: ['json'] as const,
        agents: { default: { executor: rowWordsExecutor(record) } },
        cache: 'read-write' as const,
      },
    };
  };

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/rows.e2e.ts': ROW_FIELDS_SUITE });
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('records both fills verbatim and replays the whole step on the second run', async () => {
    const first = await runExisting(project, options());
    expect(first.exitCode).toBe(0);
    const { entry } = readOnlyEntry(project);
    // "one" sits inside "Row one" on screen, and is still the model's own
    // word: neither fill is recorded as a run-time value gap.
    expect(entry.payload.actions.map((action) => action.name)).toEqual(['type', 'type']);
    expect(entry.payload.actions.map((action) => ('value' in action ? action.value : undefined))).toEqual(['one', 'two']);
    expect(entry.payload.endAnchors).toContainEqual({ role: 'status', name: 'Filled', text: 'one+two' });

    const second = await runExisting(project, options());
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(0);
    const step = resultByTitle(second, 'fills both row fields').attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!;
    expect(step.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 2, totalActions: 2 });
  }, 240_000);
});

const ABOUT_SUITE = `import { test, expect } from 'e2e';

test('opens the about page', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('open the About page');
  await expect(screen.getByRole('heading', 'About')).toBeVisible();
});
`;

/** Navigates to the About link's href from the node tree, an absolute URL on the app. */
function aboutLinkExecutor(record: { calls: number }): StepExecutor {
  return {
    name: 'about-link-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      const { tree } = await context.observe({ tree: true });
      const href = findNode(tree, (node) => node.role === 'link' && node.name === 'About')?.attributes?.['href'];
      if (href === undefined) return { status: 'failed' as const, summary: 'no About link' };
      await context.actions.navigate(href);
      return { status: 'passed' as const, summary: `opened ${href}` };
    },
  };
}

describe('trace cache: a navigate on the app replays where the app runs now', () => {
  let recordedOn: FixtureApp | undefined;
  let replayedOn: FixtureApp;
  let project: FixtureProject;

  const options = (app: FixtureApp, record: { calls: number }, strictCache: boolean) => ({
    config: {
      tests: 'tests/**/*.e2e.ts',
      targets: [{ ...webTarget('web', app.url), app: { url: app.url, identity: 'fixture-app' } }],
      agents: { default: { executor: aboutLinkExecutor(record) } },
      cache: 'read-write' as const,
    },
    runOptions: { strictCache },
  });

  beforeAll(async () => {
    recordedOn = await startFixtureApp();
    replayedOn = await startFixtureApp();
    project = createProject({ 'tests/about.e2e.ts': ABOUT_SUITE });
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await recordedOn?.close();
    await replayedOn?.close();
  });

  it('records an absolute URL on the app as its path and replays it on another origin of the app', async () => {
    const recording = { calls: 0 };
    const first = await runExisting(project, options(recordedOn!, recording, false));
    expect(first.exitCode).toBe(0);
    expect(recording.calls).toBe(1);
    const { entry } = readOnlyEntry(project);
    expect(entry.payload.actions).toEqual([{ name: 'navigate', summary: 'navigate to "/about"', url: '/about' }]);
    expect(entry.payload).toMatchObject({ startPath: '/', endPath: '/about' });

    await recordedOn!.close();
    recordedOn = undefined;
    const replay = { calls: 0 };
    const second = await runExisting(project, options(replayedOn, replay, true));
    expect(second.exitCode).toBe(0);
    expect(replay.calls).toBe(0);
    const step = resultByTitle(second, 'opens the about page').attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!;
    expect(step.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 1, totalActions: 1 });
  }, 240_000);
});
