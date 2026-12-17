/**
 * What code that outlives a test runs on: a pass of suite hooks (the
 * `beforeAll` hooks of the scopes a test enters, or the `afterAll` hooks of
 * the scopes it leaves), or the worker fixtures' teardowns.
 *
 * Every built-in that drives the engine (`app`, `screen`, `context`) is a
 * test fixture, which the fixture plan refuses to this code, so it sees
 * `platform`, `services`, and worker fixtures, and never reaches the engine.
 * How long engine state lives is the runner's, never the engine's. A hook
 * that fails is a run error naming its scope.
 */

import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { classifyError, ConfigurationError, serializeError, TestTimeoutError } from '@e2e-dev/core/lib/internal/errors';
import { inSuiteHook, type RunningSuiteHook } from '../internal/test-timeout.ts';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { AttemptTimeout } from './attempt-timeout.ts';
import type { RunError } from './records.ts';
import { planSuiteHook } from '../collect/fixture-plan.ts';
import type { SuiteHook } from '../collect/registry.ts';
import { attemptlessBuiltIns, bindFixtures, type BuiltInReader, type WorkerFixturePool } from './fixture-pool.ts';
import { runHook, type SuiteHookRunner } from './realm.ts';

/** What suite-scope code runs with. */
export interface SuiteHooksContext {
  readonly target: ResolvedTarget;
  readonly config: ResolvedConfig;
  readonly interruptSignal: AbortSignal;
  /** Started service values exposed by the `services` fixture. */
  readonly services: Readonly<Record<string, unknown>>;
  readonly workerFixtures: WorkerFixturePool;
  /** Run-level error sink: a failed worker fixture teardown. */
  readonly runErrors: RunError[];
}

/** The error for built-in `name` read by `label`; the fixture plan refuses it first, so reaching this is a runner bug. */
function testFixtureRefused(label: string): (name: string) => Error {
  return (name) => new ConfigurationError('UNSUPPORTED_CAPABILITY', `"${name}" is a test fixture, which the ${label} cannot use`);
}

/** Runs suite hooks and worker fixture teardowns, each within its own timeout. */
export class SuiteHooks implements SuiteHookRunner {
  constructor(private readonly context: SuiteHooksContext) {}

  /**
   * Runs one suite hook with the worker fixtures it names, within
   * `timeoutMs`; `test.setTimeout` in a `beforeAll` moves it, for the
   * fixtures the hook sets up as for the hook.
   */
  async run(hook: SuiteHook, timeoutMs: number): Promise<void> {
    const { target, workerFixtures } = this.context;
    const plan = planSuiteHook(target, hook);
    const label = `${hook.kind} hook`;
    const running = hook.kind === 'beforeAll' ? { name: 'a beforeAll hook', settable: true } : { name: 'an afterAll hook', settable: false };
    await this.within(label, timeoutMs, running, async (builtIns, timeout) => {
      const bound = bindFixtures({ plan, builtIns, pool: workerFixtures });
      await bound.setUp(() => timeout.checkSetup());
      timeout.checkSetup();
      await bound.call(hook);
    });
  }

  /**
   * Runs `body` within `timeoutMs`. `running` names the code to
   * `test.setTimeout`, which moves the timeout only when it is `settable`.
   */
  async within(
    label: string,
    timeoutMs: number,
    running: { readonly name: string; readonly settable: boolean },
    body: (builtIns: BuiltInReader, timeout: AttemptTimeout) => Promise<void>,
  ): Promise<void> {
    const { target, config, interruptSignal, services } = this.context;
    const builtIns = attemptlessBuiltIns(target, services, testFixtureRefused(label));
    const hookAbort = new AbortController();
    const budget = new AttemptBudget(AbortSignal.any([interruptSignal, hookAbort.signal]), new Deadline(timeoutMs));
    const timeout = new AttemptTimeout(budget, timeoutMs, undefined);
    const retryMessages: string[] = [];
    const hook: RunningSuiteHook = {
      name: running.name,
      budget,
      assertionTimeout: config.assertionTimeout,
      toPass: config.toPass,
      recordSecondaryError: (error) => { retryMessages.push(error.message); },
      ...(running.settable ? { setTimeout: (update) => (timeout.set(update(timeout.timeoutMs)) ? 'set' : 'ended') } : {}),
    };
    try {
      await inSuiteHook(hook, () => runHook(label, () => body(builtIns, timeout), timeout, () => hookAbort.abort()));
    } catch (cause) {
      if (cause instanceof TestTimeoutError && hookAbort.signal.aborted) {
        // Let cancelled retries record their last failures before reporting the hook error.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (retryMessages.length > 0) cause.message += `\n${retryMessages.join('\n')}`;
      }
      throw cause;
    }
  }

  /**
   * Tears the worker fixtures down, last set up first, each within its own
   * cleanup budget. A failed teardown is a run error.
   */
  async tearDownWorkerFixtures(report?: (error: RunError) => void | Promise<void>): Promise<void> {
    const { config, workerFixtures } = this.context;
    for (const teardown of workerFixtures.close()) {
      try {
        const label = `fixture "${teardown.name}" teardown`;
        await this.within(label, config.cleanupTimeout, { name: `a worker ${label}`, settable: false }, () => teardown.run());
      } catch (cause) {
        const error = { error: serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot }) };
        // The next teardown can block the loop before a queued failure reaches the runner.
        if (report !== undefined) await report(error);
        else this.context.runErrors.push(error);
      }
    }
  }
}
