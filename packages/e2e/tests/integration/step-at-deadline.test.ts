/**
 * A step still waiting on the engine when its phase's deadline arrives. The
 * engine call gets what is left of the phase as its budget, so it ends on its
 * own timer at the same instant as the phase's timeout. Whichever fires
 * first, the phase timed out and the step was cut: in a test body, in an
 * `afterEach` hook, and in a test an `e2e mcp` session runs.
 *
 * The two timers are real, so without the fix a case here fails on most runs,
 * not on every one; `tests/unit/phase-timeout.test.ts` holds the exact case
 * on a clock that stands still. An engine that gives up ahead of its budget,
 * as Playwright does for an action it can explain, fails the step before the
 * deadline, and that failure stays the verdict.
 */

import path from 'node:path';
import { EngineError, isTimeoutReason, type EngineCall } from '@e2e-dev/core/lib/engine/index';
import { describe, expect, it } from 'vitest';
import type { E2EConfig } from '../../src/index.ts';
import { createFakeEngine, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { createProject, resultByTitle, runProject } from '../helpers/run-project.ts';

const sessionModule = new URL('../../dist/mcp/session.js', import.meta.url).href;
const { SessionHost } = (await import(sessionModule)) as typeof import('../../src/mcp/session.ts');
const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');

/**
 * A locate the app never answers: it ends when its call's signal aborts,
 * with the timeout the signal carries when its budget ran out, else as
 * cancelled.
 */
function unanswered(_expression: unknown, call: EngineCall): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    call.signal.addEventListener(
      'abort',
      () => reject(isTimeoutReason(call.signal.reason) ? call.signal.reason : new EngineError('CANCELLED', 'locate cancelled', { retryable: false })),
      { once: true },
    );
  });
}

const hungEngine = (): FakeEngineHandle => createFakeEngine({ locate: unanswered });

/** The budgets the engine's locate calls were handed. */
const locateBudgets = (fake: FakeEngineHandle): number[] => fake.operations.filter((operation) => operation.method === 'locate').map((operation) => operation.timeoutMs);

const ROUNDS = 5;

const BODY = `import { test } from 'e2e';

for (let round = 1; round <= ${ROUNDS}; round++) {
  test(\`waits past its timeout, round \${round}\`, { timeout: 300 }, async ({ screen }) => {
    await test.step('Wait for a button', async () => {
      await screen.getByRole('button', { name: 'Never' }).waitFor({ timeout: 60_000 });
    });
  });
}
`;

const ONE = `import { test } from 'e2e';

test('waits past its timeout', { timeout: 300 }, async ({ screen }) => {
  await screen.getByRole('button', { name: 'Never' }).waitFor({ timeout: 60_000 });
});
`;

const AFTER = `import { afterEach, test } from 'e2e';

afterEach(async ({ screen }) => {
  await screen.getByRole('button', { name: 'Never' }).waitFor({ timeout: 60_000 });
});

test('passes, then waits in afterEach', async () => {});
`;

describe('steps in a waitForScreen trigger', () => {
  it('cancels a guest launch owned by an expired trigger and reports only unrelated missing awaits', async () => {
    const cancelled: string[] = [];
    const fake = createFakeEngine({
      screens: {},
      async onOpen({ overrides, signal }) {
        if (!overrides || !('probe' in overrides)) return;
        if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        cancelled.push(String(overrides.probe));
      },
    });
    const { outcome, project } = await runProject({ 'tests/guests.e2e.ts': `import { test } from 'e2e';

for (const name of ['caught', 'uncaught', 'unrelated']) {
  test(name, async ({ context, launch }) => {
    const open = (probe) => launch({ name: probe, overrides: { probe } });
    if (name === 'unrelated') void open('forgotten');
    try {
      await context.waitForScreen(() => open(name), { timeout: 150 });
    } catch (error) {
      if (name === 'uncaught' || error.code !== 'ACTION_FAILED' || !error.message.includes('trigger did not finish')) throw error;
    }
  });
}
` }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      const attempt = (name: string) => resultByTitle(outcome, name).attempts[0]!;
      expect(attempt('caught').status).toBe('passed');
      expect(attempt('uncaught').error?.code).toBe('ACTION_FAILED');
      expect(attempt('uncaught').secondaryErrors).toEqual([]);
      expect(attempt('unrelated').error).toMatchObject({ code: 'STEP_NOT_AWAITED', message: expect.stringContaining('launch()') });
      expect(attempt('unrelated').secondaryErrors).toEqual([]);
      expect(cancelled.toSorted()).toEqual(['caught', 'forgotten', 'uncaught', 'unrelated']);
    } finally {
      project.cleanup();
    }
  });

  it('keeps a guest usable in fixture teardown after cancelling its expired trigger action', async () => {
    const fake = createFakeEngine({ screens: {}, locate: unanswered });
    const { outcome, project } = await runProject({ 'tests/reuse.e2e.ts': `import { test as base } from 'e2e';

const test = base.extend({
  reviewer: async ({ launch }, use) => {
    const client = await launch({ name: 'reviewer' });
    await use(client);
    await client.screen.navigate('/cleanup');
  },
});

test('reuse the guest', async ({ context, reviewer }) => {
  try {
    await context.waitForScreen(() => reviewer.screen.getByRole('button', 'Pay').tap({ timeout: 5000 }), { timeout: 150 });
  } catch (error) {
    if (error.code !== 'ACTION_FAILED' || !error.message.includes('trigger did not finish')) throw error;
  }
});
` }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      const attempt = resultByTitle(outcome, 'reuse the guest').attempts[0]!;
      expect(attempt.error).toBeUndefined();
      expect(attempt.steps.map((step) => [step.api, step.status])).toContainEqual(['locator.tap', 'cancelled']);
      expect(attempt.steps.map((step) => [step.api, step.status])).toContainEqual(['screen.navigate', 'passed']);
    } finally {
      project.cleanup();
    }
  });

  it('cancels a pending trigger only before teardown starts', async () => {
    const events: string[] = [];
    const fake = createFakeEngine({
      screens: {},
      locate: (expression, call) => {
        events.push('locate');
        call.signal.addEventListener('abort', () => { events.push('cancel'); }, { once: true });
        return unanswered(expression, call);
      },
    });
    fake.screens!.relist((open) => {
      events.push('list');
      return open;
    });
    const { outcome, project } = await runProject({ 'tests/teardown.e2e.ts': `import { afterEach, test } from 'e2e';

afterEach(async ({ context }) => { await context.screens(); });

test('check the trigger', async ({ context, screen }) => {
  try {
    await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap({ timeout: 5000 }), { timeout: 150 });
  } catch (error) {
    if (error.code !== 'ACTION_FAILED') throw error;
  }
  await context.screens();
});
` }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      const attempt = resultByTitle(outcome, 'check the trigger').attempts[0]!;
      expect(attempt.error).toBeUndefined();
      // The test still owns the running tap after the timeout. The hook must see it cancelled.
      expect(events.slice(events.indexOf('locate'), events.indexOf('locate') + 4)).toEqual(['locate', 'list', 'cancel', 'list']);
    } finally {
      project.cleanup();
    }
  });

  it.each(['resolve', 'reject'])('keeps ownership when a parallel trigger branch can %s after blocking past the deadline', async (settlement) => {
    const fake = createFakeEngine({ screens: {}, locate: unanswered });
    const { outcome, project } = await runProject({ 'tests/parallel.e2e.ts': `import { expect, test } from 'e2e';

for (const name of ['caught', 'uncaught']) {
  test(name, async ({ context, screen }) => {
    try {
      await context.waitForScreen(async () => {
        const tap = screen.getByRole('button', 'Pay').tap({ timeout: 5000 });
        const poll = expect.poll(() => false, { timeout: 5000 }).toBe(true);
        const sibling = Promise.resolve().then(() => {
          const start = Date.now();
          while (Date.now() - start < 250) {}
          if ('${settlement}' === 'reject') throw new Error('late failure');
        });
        if ('${settlement}' === 'reject') await Promise.all([tap, poll, sibling]);
        else await Promise.race([tap, poll, sibling]);
      }, { timeout: 100 });
    } catch (error) {
      if (name === 'uncaught' || error.code !== 'ACTION_FAILED' || !error.message.includes('trigger did not finish')) throw error;
    }
  });
}
` }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      const caught = resultByTitle(outcome, 'caught').attempts[0]!;
      expect(caught.status).toBe('passed');
      expect(caught.secondaryErrors).toEqual([]);
      expect(caught.steps.map((step) => [step.api, step.status])).toEqual([
        ['context.waitForScreen', 'failed'],
        ['locator.tap', 'cancelled'],
      ]);
      const uncaught = resultByTitle(outcome, 'uncaught').attempts[0]!;
      expect(uncaught.error?.code).toBe('ACTION_FAILED');
      expect(uncaught.secondaryErrors).toEqual([]);
    } finally {
      project.cleanup();
    }
  });

  it.each([
    { kind: 'step', timeout: 200 },
    { kind: 'pause', timeout: 200 },
    { kind: 'step', timeout: 0 },
    { kind: 'pause', timeout: 0 },
  ])('releases a held $kind inside a guest trigger when the wait expires with timeout $timeout', async ({ kind, timeout }) => {
    const held: string[] = [];
    const released: string[] = [];
    const fake = createFakeEngine({ screens: {} });
    const { outcome, project } = await runProject({ 'tests/held.e2e.ts': `import { test } from 'e2e';

test('held trigger', { timeout: 1_000 }, async ({ launch, screen }) => {
  const guest = await launch({ name: 'reviewer' });
  try {
    await guest.waitForScreen(() => ${kind === 'step' ? "screen.navigate('/held')" : 'screen.pause()'}, { timeout: ${timeout} });
    throw new Error('the wait resolved');
  } catch (error) {
    if (error.code !== 'ACTION_FAILED' || !error.message.includes('trigger did not finish')) throw error;
  }
});
` }, {
      config: engineConfig(fake.engine, { retries: 0 }),
      runOptions: {
        hold: {
          steps: true,
          ask: async (step, { signal }) => {
            held.push(step.api);
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 2_000);
              signal.addEventListener('abort', () => {
                clearTimeout(timer);
                released.push(step.api);
                resolve();
              }, { once: true });
            });
          },
        },
      },
    });
    try {
      const attempt = resultByTitle(outcome, 'held trigger').attempts[0]!;
      expect(held).toEqual([kind === 'step' ? 'screen.navigate' : 'screen.pause']);
      expect(released).toEqual(held);
      expect(attempt.status).toBe('passed');
      expect(attempt.secondaryErrors).toEqual([]);
      if (kind === 'step') expect(attempt.steps.map((step) => [step.api, step.status])).toContainEqual(['screen.navigate', 'cancelled']);
    } finally {
      project.cleanup();
    }
  });

  it.each(['main', 'guest'])('keeps the last poll sample when the attempt cuts the %s trigger at their shared deadline', async (client) => {
    const fake = createFakeEngine({ screens: {} });
    const { outcome, project } = await runProject({ 'tests/shared.e2e.ts': `import { test, expect } from 'e2e';
import { setImmediate } from 'node:timers/promises';

test('shared deadline', { timeout: 400 }, async ({ context, launch }) => {
  const client = ${client === 'guest' ? "await launch({ name: 'reviewer' })" : 'context'};
  await client.waitForScreen(async () => {
    test.setTimeout(400);
    const poll = expect.poll(() => 'waiting for payment', { timeout: 0 }).toBe('paid');
    const sibling = setImmediate().then(() => {
      // Let the trigger reject before either timer fires.
      const start = Date.now();
      while (Date.now() - start < 500) {}
      throw new Error('late sibling');
    });
    await Promise.all([poll, sibling]);
  }, { timeout: 0 });
});
` }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      const attempt = resultByTitle(outcome, 'shared deadline').attempts[0]!;
      expect(attempt.error?.code).toBe('TEST_TIMEOUT');
      expect(attempt.steps.map((step) => [step.api, step.status])).toContainEqual(['context.waitForScreen', 'cancelled']);
      expect(attempt.secondaryErrors).toEqual([
        expect.objectContaining({ code: 'ASSERTION_FAILED', message: expect.stringContaining('waiting for payment') }),
      ]);
    } finally {
      project.cleanup();
    }
  });

  it('omits a trigger poll from the unrelated test timeout that follows the caught wait', async () => {
    const fake = createFakeEngine({ screens: {} });
    const { outcome, project } = await runProject({ 'tests/later.e2e.ts': `import { test, expect } from 'e2e';

test('later timeout', { timeout: 700 }, async ({ context }) => {
  const wait = context.waitForScreen(() => expect.poll(() => false, { timeout: 0 }).toBe(true), { timeout: 100 });
  await expect(wait).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('trigger did not finish') });
  await new Promise(() => {});
});
` }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      const attempt = resultByTitle(outcome, 'later timeout').attempts[0]!;
      expect(attempt.error?.code).toBe('TEST_TIMEOUT');
      expect(attempt.steps.map((step) => [step.api, step.status])).toContainEqual(['context.waitForScreen', 'failed']);
      expect(attempt.secondaryErrors).toEqual([]);
    } finally {
      project.cleanup();
    }
  });

  it('reports missing awaits when the trigger returns before the screen search times out', async () => {
    const fake = createFakeEngine({ screens: {}, locate: unanswered });
    const { outcome, project } = await runProject({ 'tests/search.e2e.ts': `import { expect, test } from 'e2e';

for (const name of ['tap', 'poll']) {
  test(name, async ({ context, screen }) => {
    const waiting = context.waitForScreen(async () => {
      if (name === 'tap') void screen.getByRole('button', 'Pay').tap({ timeout: 5_000 });
      else void expect.poll(() => false, { timeout: 5_000 }).toBe(true);
    }, { timeout: 150 });
    await expect(waiting).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('no new screen') });
  });
}
` }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      for (const [name, api] of [['tap', 'locator.tap'], ['poll', 'expect.poll']] as const) {
        const attempt = resultByTitle(outcome, name).attempts[0]!;
        expect(attempt.error).toMatchObject({ code: 'STEP_NOT_AWAITED', message: expect.stringContaining(api) });
        expect(attempt.secondaryErrors).toEqual([]);
      }
    } finally {
      project.cleanup();
    }
  });

  it('cancels a timed-out trigger at phase end and still names unrelated missing awaits', async () => {
    const fake = createFakeEngine({ screens: {}, locate: unanswered });
    const { outcome, project } = await runProject({ 'tests/trigger.e2e.ts': `import { test, expect } from 'e2e';

for (const name of ['caught', 'uncaught', 'unrelated', 'poll', 'group']) {
  test(name, async ({ context, screen }) => {
    const tap = () => screen.getByRole('button', 'Pay').tap({ timeout: 5000 });
    const trigger = name === 'poll' ? () => expect.poll(() => false, { timeout: 5000 }).toBe(true)
      : name === 'group' ? () => test.step('pay', tap) : tap;
    try {
      await context.waitForScreen(trigger, { timeout: 150 });
      throw new Error('the wait resolved');
    } catch (error) {
      if (name === 'uncaught' || error.code !== 'ACTION_FAILED') throw error;
    }
    if (name === 'unrelated') void screen.getByRole('button', 'Forgotten').waitFor();
  });
}
` }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      const attempt = (name: string) => resultByTitle(outcome, name).attempts[0]!;
      expect(attempt('caught').error).toBeUndefined();
      expect(attempt('caught').steps.map((step) => [step.api, step.status])).toEqual([
        ['context.waitForScreen', 'failed'],
        ['locator.tap', 'cancelled'],
      ]);
      expect(attempt('uncaught').error?.code).toBe('ACTION_FAILED');
      expect(attempt('uncaught').secondaryErrors).toEqual([]);
      expect(attempt('unrelated').error).toMatchObject({ code: 'STEP_NOT_AWAITED', message: expect.stringMatching(/locator\.waitFor.*Forgotten/) });
      expect(attempt('poll').status).toBe('passed');
      expect(attempt('poll').secondaryErrors).toEqual([]);
      expect(attempt('group').status).toBe('passed');
    } finally {
      project.cleanup();
    }
  });
});

describe('a step waiting on the engine at its deadline', () => {
  it('times the test out and cancels the step', async () => {
    const fake = hungEngine();
    const { outcome, project } = await runProject({ 'tests/body.e2e.ts': BODY }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      // The premise: the call ran on what was left of the test, not on the step's own 60 s.
      expect(locateBudgets(fake).length).toBeGreaterThanOrEqual(ROUNDS);
      for (const budget of locateBudgets(fake)) expect(budget).toBeLessThanOrEqual(300);
      for (let round = 1; round <= ROUNDS; round++) {
        const result = resultByTitle(outcome, `waits past its timeout, round ${round}`);
        const attempt = result.attempts[0]!;
        expect(result.status, JSON.stringify(attempt.error)).toBe('timed-out');
        expect(attempt.error).toMatchObject({ code: 'TEST_TIMEOUT' });
        expect(attempt.steps.map((step) => [step.api, step.status, step.error?.code])).toEqual([
          ['test.step', 'cancelled', undefined],
          ['locator.waitFor', 'cancelled', 'CANCELLED'],
        ]);
      }
    } finally {
      project.cleanup();
    }
  });

  it('times an afterEach hook out', async () => {
    const fake = hungEngine();
    const { outcome, project } = await runProject({ 'tests/after.e2e.ts': AFTER }, { config: engineConfig(fake.engine, { cleanupTimeout: 300, retries: 0 }) });
    try {
      for (const budget of locateBudgets(fake)) expect(budget).toBeLessThanOrEqual(300);
      const attempt = resultByTitle(outcome, 'passes, then waits in afterEach').attempts[0]!;
      expect(attempt.error).toMatchObject({ code: 'TEST_TIMEOUT', phase: 'afterEach', message: 'afterEach hook timed out' });
      expect(attempt.steps.map((step) => [step.api, step.status, step.error?.code])).toEqual([['locator.waitFor', 'cancelled', 'CANCELLED']]);
    } finally {
      project.cleanup();
    }
  });

  it('times out a test an e2e mcp session runs', async () => {
    const fake = hungEngine();
    const project = createProject({ 'tests/one.e2e.ts': ONE });
    const sessions = new SessionHost({
      locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
      loadConfig: async (configPath) => ({
        ...resolveConfig(engineConfig(fake.engine, { retries: 0 }) as E2EConfig as never, { projectRoot: project.dir, env: {}, configPath }),
        configPath,
      }),
      loadEngineConfig: () => Promise.reject(new Error('this session opens on the config')),
      env: {},
      headed: false,
      log: () => undefined,
    });
    try {
      const opened = await sessions.open({ test: 'tests/one.e2e.ts' });
      expect(opened).toMatch(/^Test "waits past its timeout" .* timed out after \S+; 1 step ran\.\nTEST_TIMEOUT: test timed out after 300 ms in phase body\n/);
      for (const budget of locateBudgets(fake)) expect(budget).toBeLessThanOrEqual(300);
    } finally {
      await sessions.close('done');
      project.cleanup();
    }
  });
});
