/** Scrolling to text settles each page once, including on a zero-turn replay. */

import { describe, expect, it } from 'vitest';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { engineFailure } from '../helpers/engine-runtime.ts';
import { createFakeEngine, FAKE_APP, FAKE_APP_URL } from '../helpers/fake-engine.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, resultByTitle, runExisting } from '../helpers/run-project.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';

const SUITE = `import { test, expect } from 'e2e';
test('reaches and taps the row', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('reach and tap the final row');
  await expect(screen.getByRole('status', { name: 'Result' })).toHaveText('tapped');
});`;

describe('the look after scrolling to text', () => {
  it.each([0, 2])('keeps the stability check without another change wait after %i pages', async (pages) => {
    let observations = 0;
    let afterScroll = 0;
    let executorCalls = 0;
    let observationsAtLastSwipe = 0;
    const beforeTap: number[] = [];
    const fake = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      observe: () => { observations += 1; },
      perform: (_ref, action) => {
        if (action.kind === 'swipe') observationsAtLastSwipe = observations;
        if (action.kind === 'tap') beforeTap.push(observations - observationsAtLastSwipe);
      },
      scene: () => {
        const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
        return [result, {
          id: 'row', role: 'button', name: 'Final row', appearsAfterSwipes: pages,
          rect: { x: 0, y: 20, width: 100, height: 40 },
          on: (action) => { if (action.kind === 'tap') result.text = 'tapped'; },
        }];
      },
    });
    const executor: StepExecutor = {
      name: 'scroll-settle', version: '1',
      async runStep(context) {
        executorCalls += 1;
        await context.observe();
        await context.actions.scrollUntil('Final row', 'down');
        const started = observations;
        const screen = await context.observe();
        afterScroll = observations - started;
        await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
        return { status: 'passed', summary: 'tapped the final row' };
      },
    };
    const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
    const options = {
      appUrl: FAKE_APP_URL,
      config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'device', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } }, cache: 'read-write' as const },
    };
    try {
      const recorded = await runExisting(project, options);
      const replayed = await runExisting(project, options);
      expect(recorded.exitCode, JSON.stringify(recorded.report.run.errors)).toBe(0);
      expect(replayed.exitCode).toBe(0);
      expect(executorCalls).toBe(1);
      const replay = resultByTitle(replayed, 'reaches and taps the row').attempts[0]!.steps.find((step) => step.api === 'agent.act');
      expect(replay?.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 2 });
      expect(afterScroll).toBe(2);
      if (pages > 0) expect(beforeTap).toEqual([4, 4]);
    } finally {
      project.cleanup();
    }
  });

  it('still waits for the final scrollIntoView operation to change the screen', async () => {
    let afterScroll: string | undefined;
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['tap', 'swipe', 'scrollIntoView'],
      scene: (stage) => {
        const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
        return [result, {
          id: 'row', role: 'button', name: 'Final row',
          rect: { x: 0, y: 900, width: 100, height: 40 },
          on: (action, row) => {
            // The browser scrolls the row in at once; the page reacts to it later.
            if (action.kind === 'scrollIntoView') {
              row.rect = { x: 0, y: 20, width: 100, height: 40 };
              stage.after(250, () => { result.text = 'in view'; });
            }
            if (action.kind === 'tap') result.text = 'tapped';
          },
        }];
      },
    });
    const executor: StepExecutor = {
      name: 'scroll-into-view',
      async runStep(context) {
        await context.observe();
        await context.actions.scrollUntil('Final row', 'down');
        const screen = await context.observe();
        afterScroll = screen.text;
        await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
        return { status: 'passed', summary: 'tapped the final row' };
      },
    };
    const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
    try {
      const outcome = await runExisting(project, {
        appUrl: FAKE_APP_URL,
        config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'surface', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } } },
      });
      expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
      expect(afterScroll).toContain('in view');
    } finally {
      project.cleanup();
    }
  });

  /** Runs one step that scrolls to "Final row" on `engine` and reports how the scroll ended. */
  async function scrollToFinalRow(engine: ReturnType<typeof createFakeEngine>['engine']): Promise<string | undefined> {
    let error: string | undefined;
    const executor: StepExecutor = {
      name: 'scroll-to-row',
      async runStep(context) {
        await context.observe();
        try {
          await context.actions.scrollUntil('Final row', 'down');
        } catch (cause) {
          error = (cause as { code?: string }).code;
        }
        return { status: 'passed', summary: 'scrolled' };
      },
    };
    const project = createProject({ 'tests/scroll.e2e.ts': SUITE.replace(/\n  await expect[^\n]*/u, '') });
    try {
      const outcome = await runExisting(project, {
        appUrl: FAKE_APP_URL,
        config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'surface', engine, app: FAKE_APP }], agents: { default: { executor } } },
      });
      expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
    } finally {
      project.cleanup();
    }
    return error;
  }

  it('reads the row again when a windowed list remounted it between the look and the scroll into view', async () => {
    let intoView = 0;
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action) => {
        if (action.kind !== 'scrollIntoView') return;
        intoView += 1;
        if (intoView === 1) throw engineFailure('NODE_STALE', 'the row was remounted', true);
      },
      scene: () => [{ id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 20, width: 100, height: 40 } }],
    });
    expect(await scrollToFinalRow(fake.engine)).toBeUndefined();
    expect(intoView).toBe(2);
  });

  it('finds a row in view that keeps moving, when the engine refuses to scroll it into view', async () => {
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action) => {
        if (action.kind === 'scrollIntoView') throw engineFailure('NOT_ACTIONABLE', 'the element cannot be scrolled into view: it is still moving', false);
      },
      scene: () => [{ id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 20, width: 100, height: 40 } }],
    });
    expect(await scrollToFinalRow(fake.engine)).toBeUndefined();
  });

  it('pages once more when the scroll into view leaves a row past the edge, as a device does for a row outside any scroll container', async () => {
    let swipes = 0;
    const row: ScriptedNode = { id: 'row', role: 'button', name: 'Final row', appearsAfterSwipes: 1, rect: { x: 0, y: 900, width: 100, height: 40 } };
    const fake = createFakeEngine({
      platform: 'ios',
      actions: ['swipe', 'scrollIntoView'],
      perform: (_ref, action) => {
        if (action.kind !== 'swipe') return;
        swipes += 1;
        if (swipes === 2) row.rect = { x: 0, y: 20, width: 100, height: 40 };
      },
      scene: () => [row],
    });
    expect(await scrollToFinalRow(fake.engine)).toBeUndefined();
    expect(swipes).toBe(2);
  });
});
