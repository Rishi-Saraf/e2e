/**
 * Engine targets: a target whose surface is a
 * defineEngine body. Covers the full pipeline — config, worker, adapter,
 * executor socket, lifecycle, capability gating, and the report — with a toy
 * in-memory engine and a hand-rolled executor, no model and no browser.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, type EnginePrepareOptions, type LocatorExpression } from '@e2e-dev/core/lib/engine/index';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, runProjectWithConfigFile } from '../helpers/run-project.ts';
import { snapshot } from '../helpers/snapshot.ts';

const builtRunnerModule = new URL('../../dist/run/runner.js', import.meta.url).href;
const { run } = (await import(builtRunnerModule)) as typeof import('../../src/run/runner.ts');

const SUITE = `import { test } from 'e2e';

test('agent drives the toy device', async ({ app, agent }) => {
  await app.open();
  await agent.act('increment the counter to 2');
});
`;

const SCREEN_SUITE = `import { test, expect } from 'e2e';

test('screen is unavailable on an engine without location', async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByRole('button')).toBeVisible();
});
`;

const DETERMINISTIC_SUITE = `import { test, expect } from 'e2e';

test('screen and expect drive the toy device over locate', async ({ app, screen }) => {
  await app.open();
  await screen.getByRole('button', { name: 'Increment' }).tap();
  await screen.getByRole('button', { name: 'Increment' }).tap();
  await expect(screen.getByRole('status')).toHaveText('2');
});
`;

const WORKER_LOG_SUITE = `import { test, expect } from 'e2e';

test('the button is there', async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByRole('button', { name: 'Go' })).toBeVisible();
});
`;

/** An engine in a config file, so the runner spawns a worker process and the start line crosses IPC. */
const WORKER_LOG_CONFIG = `import type { E2EConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

const node = { ref: { id: 'n1', revision: '' }, role: 'button', name: 'Go', states: { hidden: false } };

export default {
  tests: 'tests/**/*.e2e.ts',
  targets: [{ name: 'hosted', engine: defineEngine({
    name: 'hosted-fake',
    version: '1.0.0',
    platform: 'ios',
    async start(options) {
      options.onEvent({ type: 'notice', message: 'watch live at https://example.test/sessions/abc' });
      return {
        open: async () => ({
          async observe() { return { location: 'app://fake/Home', root: node, viewport: { width: 1280, height: 720 } }; },
          async locate() { return [node]; },
          openApp: async () => undefined,
          dispose: async () => undefined,
        }),
        dispose: async () => undefined,
      };
    },
  }) }],
  workers: 1,
  cache: 'off',
} satisfies E2EConfig;
`;

/** A config-file engine whose `prepare` hands each worker process a device of its own, which its `start` names. */
const PREPARED_WORKERS_CONFIG = `import type { E2EConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

const node = { ref: { id: 'n1', revision: '' }, role: 'button', name: 'Go', states: { hidden: false } };

export default {
  tests: 'tests/**/*.e2e.ts',
  targets: [{ name: 'pool', engine: defineEngine({
    name: 'pool-fake',
    version: '1.0.0',
    platform: 'ios',
    async prepare({ maxWorkers, onEvent }) {
      onEvent({ type: 'notice', message: 'prepared for ' + maxWorkers + ' workers' });
      return { workers: Array.from({ length: maxWorkers }, (_, slot) => ({ device: 'sim-' + slot })) };
    },
    async start({ worker, onEvent }) {
      onEvent({ type: 'notice', message: 'booted ' + JSON.stringify(worker) });
      return {
        open: async () => ({
          async observe() { return { location: 'app://fake/Home', root: node, viewport: { width: 1280, height: 720 } }; },
          async locate() { return [node]; },
          openApp: async () => undefined,
          dispose: async () => undefined,
        }),
        dispose: async () => undefined,
      };
    },
  }) }],
  workers: 2,
  cache: 'off',
} satisfies E2EConfig;
`;

/** Holds its worker long enough that the other file starts a second one. */
const SLOW_SUITE = (title: string) => `import { test, expect } from 'e2e';

test('${title}', async ({ app, screen }) => {
  await app.open();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await expect(screen.getByRole('button', { name: 'Go' })).toBeVisible();
});
`;

/** What the toy's `prepare` hands each worker: the simulator it booted. */
interface ToyDevice {
  readonly device: string;
}

/** A two-node screen: a counter value and a button that increments it. */
function toyEngine(
  options: {
    withLocate?: boolean;
    withPrepare?: 'ok' | 'fail' | 'hang-dispose';
  } = {},
) {
  const lifecycle: string[] = [];
  let booted: string | undefined;
  let count = 0;
  const nodes = (): SemanticNode[] => [
    { ref: { id: 'counter', revision: '' }, role: 'status', name: 'count', text: String(count) },
    { ref: { id: 'increment', revision: '' }, role: 'button', name: 'Increment' },
  ];
  const engine = defineEngine<ToyDevice>({
    name: 'toy-device',
    version: '1.0.0',
    platform: 'ios',
    ...(options.withPrepare === undefined
      ? {}
      : {
          async prepare(prepareOptions: EnginePrepareOptions) {
            lifecycle.push('prepare');
            prepareOptions.onEvent({ type: 'notice', message: `provisioning toy devices for ${prepareOptions.targetName}` });
            if (options.withPrepare === 'fail') throw new Error('toolchain missing');
            // Long enough that a clock started after this hook is measurably
            // later than the notice it just logged.
            await new Promise((resolve) => setTimeout(resolve, 50));
            return {
              // One device per worker: core hands worker n entry n.
              workers: [{ device: 'sim-a' }, { device: 'sim-b' }],
              // Releases what prepare acquired: after the last worker, on every exit path.
              async dispose() {
                lifecycle.push('prepare.dispose');
                if (options.withPrepare === 'hang-dispose') {
                  // Ignores its signal on purpose: the runner must not wait on it.
                  await new Promise(() => undefined);
                }
              },
            };
          },
        }),
    async start(startOptions) {
      lifecycle.push('start');
      booted = startOptions.worker?.device;
      // A fact that only exists once the worker is up: which device it got.
      startOptions.onEvent({ type: 'notice', message: `booted ${startOptions.worker?.device ?? 'no device'}` });
      return {
        async open() {
          lifecycle.push('open');
          return {
            async observe() {
              return snapshot(nodes());
            },
            actions: { kinds: ['tap', 'fill', 'press', 'selectOption'] },
            async perform(ref, action) {
              if (ref.id !== 'increment' || action.kind !== 'tap') {
                throw new Error(`cannot ${action.kind} node ${ref.id}`);
              }
              count += 1;
            },
            ...(options.withLocate !== true
              ? {}
              : {
                  async locate(expression: LocatorExpression) {
                    // Toy resolution: match by role, and by name when the query has one.
                    if (expression.kind !== 'query') return [];
                    const value = expression.query.value;
                    const role =
                      expression.query.kind === 'role' && value.kind === 'string' ? value.value : undefined;
                    const name =
                      expression.query.name?.kind === 'string' ? expression.query.name.value : undefined;
                    return nodes().filter(
                      (node) =>
                        (role === undefined || node.role === role) &&
                        (name === undefined || node.name === name),
                    );
                  },
                }),
            async openApp() {
              lifecycle.push('restart');
            },
            async dispose() {
              lifecycle.push('close');
            },
          };
        },
        async dispose() {
          lifecycle.push('dispose');
        },
      };
    },
  });
  return { booted: () => booted, engine, lifecycle, current: () => count };
}

/** Observes, taps until the counter reads the goal, verifies, concludes. */
const tapper: StepExecutor = {
  name: 'toy-tapper',
  version: '1',
  async runStep(context) {
    // The executor is told exactly which grammar the surface honors: perform
    // gives tap/type/press/select, and this toy has no swipe, navigate, or
    // bare-point tap.
    const verbs = [...context.target.verbs].toSorted();
    if (context.target.platform !== 'ios' || verbs.join() !== 'press,select,tap,type,typeSecret') {
      return { status: 'failed', summary: `unexpected target ${context.target.platform} ${verbs.join()}` };
    }
    for (let round = 0; round < 5; round += 1) {
      const observation = await context.observe();
      const match = /#counter status "count" text="(\d+)"/.exec(observation.text);
      const value = Number(match?.[1] ?? Number.NaN);
      if (value === 2) {
        return { status: 'passed', summary: `counter reached 2 after ${round} taps` };
      }
      await context.actions.tap({ id: 'increment' });
    }
    return { status: 'failed', summary: 'counter never reached 2' };
  },
};

describe('engine targets', () => {
  it('runs an agent step over the adapter, with lifecycle and honest provenance', async () => {
    const toy = toyEngine();
    const project = createProject({ 'tests/toy.e2e.ts': SUITE });
    try {
      const outcome = await run({
        cwd: project.dir,
        rawConfig: {
          targets: [{ name: 'toy-sim', engine: toy.engine }],
          agents: { default: { executor: tapper, maxModelCalls: 10 } },
          cache: 'off',
        },
        env: { ...process.env, APP_URL: '', CI: '' },
        quiet: true,
      });
      expect(outcome.exitCode).toBe(0);
      expect(toy.current()).toBe(2);
      expect(toy.lifecycle).toEqual(['start', 'open', 'restart', 'close', 'dispose']);
      const reportTarget = outcome.report.run.targets.find((entry) => entry.id === 'toy-sim');
      expect(reportTarget?.engine.name).toBe('toy-device');
      expect(reportTarget?.platform).toBe('ios');
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('fails a screen test loud with UNSUPPORTED_CAPABILITY', async () => {
    const toy = toyEngine();
    const project = createProject({ 'tests/screen.e2e.ts': SCREEN_SUITE });
    try {
      const outcome = await run({
        cwd: project.dir,
        rawConfig: {
          targets: [{ name: 'toy-sim', engine: toy.engine }],
          agents: { default: { executor: tapper } },
          cache: 'off',
        },
        env: { ...process.env, APP_URL: '', CI: '' },
        quiet: true,
      });
      expect(outcome.exitCode).toBe(2);
      expect(outcome.results[0]?.attempts.at(-1)?.error).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', category: 'configuration' });
    } finally {
      project.cleanup();
    }
  });

  it('disposes each handle before the worker that opened it', async () => {
    const toy = toyEngine({ withLocate: true });
    const project = createProject({ 'tests/screen.e2e.ts': DETERMINISTIC_SUITE });
    try {
      const outcome = await run({
        cwd: project.dir,
        rawConfig: {
          targets: [{ name: 'toy-sim', engine: toy.engine }],
          cache: 'off',
        },
        env: { ...process.env, APP_URL: '', CI: '' },
        quiet: true,
      });
      expect(outcome.exitCode).toBe(0);
      expect(toy.lifecycle).toEqual(['start', 'open', 'restart', 'close', 'dispose']);
    } finally {
      project.cleanup();
    }
  });

  it('prepares an engine once in the runner as a setup step before the plan, narrating through notice events', async () => {
    const toy = toyEngine({ withLocate: true, withPrepare: 'ok' });
    const project = createProject({ 'tests/screen.e2e.ts': DETERMINISTIC_SUITE });
    const notices: { target: string; message: string }[] = [];
    const setup: { kind: string; state: string; engine?: string; durationMs?: number }[] = [];
    /** Event types in order of first appearance. */
    const order: string[] = [];
    /** Every event type in sequence, notices with their message. */
    const sequence: string[] = [];
    let noticeAt = 0;
    const env: NodeJS.ProcessEnv = { ...process.env, APP_URL: '', CI: '' };
    try {
      const outcome = await run({
        cwd: project.dir,
        rawConfig: {
          targets: [{ name: 'toy-sim', engine: toy.engine }],
          cache: 'off',
        },
        env,
        quiet: true,
        onEvent: (event) => {
          if (!order.includes(event.type)) order.push(event.type);
          sequence.push(event.type === 'notice' ? `notice:${event.message}` : event.type);
          if (event.type === 'notice') {
            notices.push({ target: event.target, message: event.message });
            // The prepare notice, which startedAt is measured against.
            if (noticeAt === 0) noticeAt = Date.parse(event.at);
          }
          if (event.type === 'setup') {
            setup.push({
              kind: event.step.kind,
              state: event.state,
              ...(event.step.kind === 'prepare' ? { engine: event.step.engine } : {}),
              ...(event.state === 'finished' ? { durationMs: event.durationMs } : {}),
            });
          }
        },
      });
      expect(outcome.exitCode).toBe(0);
      expect(toy.lifecycle).toEqual(['prepare', 'start', 'open', 'restart', 'close', 'dispose', 'prepare.dispose']);
      // The worker's start line arrives as the same event, its target
      // named by the event and its worker by the message.
      expect(notices).toEqual([
        { target: 'toy-sim', message: 'provisioning toy devices for toy-sim' },
        // The toy hands over two entries whatever maxWorkers asks, and the run says it uses one.
        { target: 'toy-sim', message: 'engine toy-device prepared 2 worker entries for at most 1 worker; the run uses the first 1' },
        { target: 'toy-sim', message: 'worker 0: booted sim-a' },
      ]);
      expect(sequence.indexOf('notice:worker 0: booted sim-a')).toBeGreaterThan(sequence.indexOf('collected'));
      // The one worker got the first entry prepare handed over.
      expect(toy.booted()).toBe('sim-a');
      // Collection and provisioning are setup steps between the header and
      // the plan; the notice narrates under the prepare step, which names the
      // engine and lasts at least the hook's own wait.
      expect(order.slice(0, 6)).toEqual(['run-started', 'setup', 'notice', 'plan', 'collected', 'test-started']);
      expect(setup.map((step) => `${step.kind}:${step.state}`)).toEqual([
        'collect:started',
        'collect:finished',
        'prepare:started',
        'prepare:finished',
      ]);
      const prepared = setup[3]!;
      expect(prepared.engine).toBe('toy-device');
      expect(prepared.durationMs).toBeGreaterThanOrEqual(40);
      // The clock starts with the plan: the report's startedAt is later than
      // the download it narrated (with a margin for a timer firing early).
      expect(Date.parse(outcome.report.run.startedAt)).toBeGreaterThanOrEqual(noticeAt + 40);
    } finally {
      project.cleanup();
    }
  });

  it('streams a start notice from a worker process as a notice naming the target', async () => {
    const notices: { target: string; message: string }[] = [];
    const { outcome, project } = await runProjectWithConfigFile(
      { 'tests/go.e2e.ts': WORKER_LOG_SUITE },
      {
        appUrl: '',
        configSource: WORKER_LOG_CONFIG,
        runOptions: {
          onEvent: (event) => {
            if (event.type === 'notice') notices.push({ target: event.target, message: event.message });
          },
        },
      },
    );
    try {
      expect(outcome.exitCode).toBe(0);
      expect(notices).toEqual([{ target: 'hosted', message: 'worker 0: watch live at https://example.test/sessions/abc' }]);
    } finally {
      project.cleanup();
    }
  });

  it('passes only the destination engine reservations to a launch in a worker process', async () => {
    const notices: string[] = [];
    const { outcome, project } = await runProjectWithConfigFile({
      'tests/launch.e2e.ts': `import { test } from 'e2e';
test('desktop', { targets: ['site'] }, async ({ launch }) => {
  const phone = await launch({ name: 'buyer', target: 'phone' });
  await phone.app.open();
});
test('mobile', { targets: ['phone'] }, async ({ app }) => { await app.open(); });`,
    }, {
      configSource: `import { defineEngine } from 'e2e/engine';
const engine = (name) => defineEngine({
  name, version: '1.0.0', platform: name,
  async prepare({ reservedResources, onEvent }) {
    if (reservedResources !== undefined) onEvent({ type: 'notice', message: 'reserved ' + JSON.stringify(reservedResources) });
    return { reservedResources: [name + '-slot'], workers: [{ private: name }] };
  },
  async start() {
    return {
      open: async () => ({ openApp: async () => {}, dispose: async () => {} }),
      dispose: async () => {},
    };
  },
});
export default {
  targets: [{ name: 'site', engine: engine('browser') }, { name: 'phone', engine: engine('handset') }],
  workers: 1, cache: 'off',
};`,
      runOptions: { onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } },
    });
    try {
      expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
      expect(notices).toContainEqual(expect.stringContaining('reserved ["handset-slot"]'));
    } finally {
      project.cleanup();
    }
  });

  it('hands each worker process only its own entry of what prepare returned', async () => {
    const notices: string[] = [];
    const { outcome, project } = await runProjectWithConfigFile(
      { 'tests/one.e2e.ts': SLOW_SUITE('first'), 'tests/two.e2e.ts': SLOW_SUITE('second') },
      {
        appUrl: '',
        configSource: PREPARED_WORKERS_CONFIG,
        runOptions: {
          onEvent: (event) => {
            if (event.type === 'notice') notices.push(event.message);
          },
        },
      },
    );
    try {
      expect(outcome.exitCode).toBe(0);
      expect(notices[0]).toBe('prepared for 2 workers');
      // Each worker's start line names its slot, so the two boots tell apart.
      expect(notices.slice(1).toSorted()).toEqual(['worker 0: booted {"device":"sim-0"}', 'worker 1: booted {"device":"sim-1"}']);
    } finally {
      project.cleanup();
    }
  });

  it('says once per target that a run-wide video skips an engine that cannot record one, however many workers open on it', async () => {
    const notices: { target: string; message: string }[] = [];
    const { outcome, project } = await runProjectWithConfigFile(
      { 'tests/one.e2e.ts': SLOW_SUITE('first'), 'tests/two.e2e.ts': SLOW_SUITE('second') },
      {
        appUrl: '',
        configSource: PREPARED_WORKERS_CONFIG,
        runOptions: {
          video: 'on',
          onEvent: (event) => {
            if (event.type === 'notice') notices.push({ target: event.target, message: event.message });
          },
        },
      },
    );
    try {
      expect(outcome.exitCode).toBe(0);
      // Both workers booted and opened a handle that declares no video.
      expect(notices.filter(({ message }) => message.includes(': booted '))).toHaveLength(2);
      expect(notices.filter(({ message }) => message.includes('video'))).toEqual([
        { target: 'pool', message: 'video records only on targets whose engine can record it; target "pool" (engine pool-fake) records no video' },
      ]);
    } finally {
      project.cleanup();
    }
  });

  it('ends the run before any worker starts when prepare fails', async () => {
    const toy = toyEngine({ withLocate: true, withPrepare: 'fail' });
    const project = createProject({ 'tests/screen.e2e.ts': DETERMINISTIC_SUITE });
    const errors: { message: string; phase: string | undefined }[] = [];
    try {
      const outcome = await run({
        cwd: project.dir,
        rawConfig: {
          targets: [{ name: 'toy-sim', engine: toy.engine }],
          cache: 'off',
        },
        env: { ...process.env, APP_URL: '', CI: '' },
        quiet: true,
        onEvent: (event) => {
          if (event.type === 'run-error') {
            errors.push({ message: event.error.message, phase: event.error.phase });
          }
        },
      });
      expect(outcome.status).toBe('error');
      expect(outcome.results).toEqual([]);
      // No worker ever started: nothing to open, nothing to dispose. A
      // prepare that throws returned no dispose, so it rolls back on its own.
      expect(toy.lifecycle).toEqual(['prepare']);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toContain('toolchain missing');
      expect(errors[0]?.phase).toBe('launch');
    } finally {
      project.cleanup();
    }
  });

  it('abandons a prepare dispose that outlives the cleanup budget as a cleanup error instead of hanging the run', async () => {
    const toy = toyEngine({ withLocate: true, withPrepare: 'hang-dispose' });
    const project = createProject({ 'tests/screen.e2e.ts': DETERMINISTIC_SUITE });
    const errors: { code: string; phase: string | undefined }[] = [];
    try {
      const outcome = await run({
        cwd: project.dir,
        rawConfig: {
          targets: [{ name: 'toy-sim', engine: toy.engine }],
          cache: 'off',
          cleanupTimeout: 300,
        },
        env: { ...process.env, APP_URL: '', CI: '' },
        quiet: true,
        onEvent: (event) => {
          if (event.type === 'run-error') errors.push({ code: event.error.code, phase: event.error.phase });
        },
      });
      // The tests ran and passed; only the teardown is in error, and the run still reported.
      expect(outcome.results.map((result) => result.status)).toEqual(['passed']);
      expect(toy.lifecycle).toEqual(['prepare', 'start', 'open', 'restart', 'close', 'dispose', 'prepare.dispose']);
      expect(errors).toEqual([{ code: 'CLEANUP_TIMEOUT', phase: 'cleanup' }]);
    } finally {
      project.cleanup();
    }
  });
});
