/**
 * A step builder that runs each step under the budget it declares, as the
 * harness does (`EngineStepOptions.timeout`): the action timeout by default,
 * the one a function returns, none of its own for false. A copy of
 * `engineStepFactory` in core's `src/run/engine-steps.ts`, which an engine's
 * tests cannot import: keep the two in step.
 */

import { TestError, withTimeout, type EngineCall, type EngineStepBudget, type EngineStepFactory, type EngineStepOptions } from '@e2e-dev/core/engine';

export function testSteps(actionMs: number, options: { readonly assertionMs?: number; readonly testMs?: number; readonly screenId?: string } = {}): EngineStepFactory {
  const signal = new AbortController().signal;
  const testMs = options.testMs ?? 30_000;
  const budgetOf = (declared: EngineStepBudget | undefined, name: string) => {
    if (declared === false) return false;
    if (declared === undefined || declared === 'action') return actionMs;
    if (declared === 'assertion') return options.assertionMs ?? actionMs;
    if (typeof declared === 'number') return stepTimeout(declared, name);
    return testMs;
  };
  return <Args extends unknown[], Result>(step: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) =>
    (...args: Args): Promise<Result> => {
      const declared = typeof step.timeout === 'function' ? step.timeout(...args) : step.timeout;
      const budget = budgetOf(declared, step.name);
      const call: EngineCall = { signal, timeoutMs: budget === false ? testMs : budget, origin: 'test', ...(options.screenId === undefined ? {} : { screenId: options.screenId }) };
      const pending = run(call, ...args);
      if (budget === false) return pending;
      return withTimeout(pending, budget, () => new TestError('ACTION_FAILED', `${step.name} exceeded its timeout of ${budget}ms`));
    };
}

/** A step's own numeric `timeout`, as core reads it: 0 is no limit, and a negative or non-finite one is refused. */
function stepTimeout(timeout: number, api: string): number {
  if (!Number.isFinite(timeout) || timeout < 0) throw new TestError('INVALID_ARGUMENT', `${api} timeout must be a finite number of milliseconds, 0 or more; got ${String(timeout)}`);
  return timeout === 0 ? Number.POSITIVE_INFINITY : timeout;
}
