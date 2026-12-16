import { describe, expect, it } from 'vitest';
import type { EngineCall } from '../../src/engine/index.ts';
import { timeoutOption } from '../../src/internal/options.ts';
import { Deadline } from '../../src/internal/time.ts';
import type { LocatorEngine } from '../../src/locator/engine.ts';
import { AttemptBudget } from '../../src/run/budget.ts';
import { engineStepFactory, type StepEnvironment } from '../../src/run/engine-steps.ts';

/** The budget a `'lifecycle'` step's code is handed, on an engine with `lifecycleTimeout` in a session whose deadline is `deadlineMs`. */
async function lifecycleBudget(lifecycleTimeout: number | undefined, deadlineMs: number, kind: 'navigation' | 'lifecycle' = 'lifecycle', navigationTimeout?: number): Promise<number> {
  const signal = new AbortController().signal;
  const engine = {
    lifecycleTimeout,
    navigationTimeout,
    actionTimeout: 30_000,
    assertionTimeout: 5_000,
    operation: (timeoutMs: number | undefined): EngineCall => ({ signal, timeoutMs: timeoutMs ?? 30_000, origin: 'test' }),
  } as unknown as LocatorEngine;
  const environment = {
    steps: { run: (_kind: string, _name: string, _label: string, body: () => Promise<unknown>) => body() },
    budget: new AttemptBudget(signal, new Deadline(deadlineMs)),
    config: { timeout: 120_000 },
  } as unknown as StepEnvironment;
  const navigate = engineStepFactory(environment, engine)({ name: 'screen.reload', timeout: kind }, async (call) => call.timeoutMs);
  return await navigate();
}

describe('a lifecycle step', () => {
  it.each([false, 'test', 'lifecycle', null, Number.NaN, -1])('rejects a raw %s timeout before budget selection', (timeout) => {
    expect(() => timeoutOption({ timeout })).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('uses the navigation default only for steps that request it', async () => {
    expect(await lifecycleBudget(500, Infinity, 'navigation', 25)).toBe(25);
    expect(await lifecycleBudget(500, Infinity, 'lifecycle', 25)).toBe(500);
    expect(await lifecycleBudget(500, Infinity, 'navigation')).toBe(500);
  });

  it('gets the config timeout, 120000 by default, in a session with no deadline', async () => {
    expect(await lifecycleBudget(undefined, Number.POSITIVE_INFINITY)).toBe(120_000);
  });

  it('gets the timeout launch({ timeout }) set', async () => {
    expect(await lifecycleBudget(150, Number.POSITIVE_INFINITY)).toBe(150);
  });

  it('is capped by what is left of the test', async () => {
    const budget = await lifecycleBudget(undefined, 1_000);
    expect(budget).toBeGreaterThan(0);
    expect(budget).toBeLessThanOrEqual(1_000);
  });
});
