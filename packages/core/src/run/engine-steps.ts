/**
 * The step builder an engine's `extend` receives: each function it builds
 * opens a step before any engine code runs, resolves the step's budget, and
 * hands the engine's code an `EngineCall` bounded by it.
 */
import type { EngineCall, EngineStepBudget, EngineStepFactory, EngineStepOptions } from '../engine/index.ts';
import { engineCall } from '../engine/timing.ts';
import { asEngineError, ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { stepTimeout, withAbort, withTimeout } from '../internal/time.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { ResolvedConfig } from '../config/resolve.ts';
import type { ClientEnvironment } from './client.ts';

/** Step names: a dotted path of lower-camel identifiers, such as `screen.navigate`. */
const STEP_NAME_PATTERN = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;

/** What a step builder runs its steps in; `config.timeout` bounds a lifecycle step no program default bounds. */
export type StepEnvironment = Pick<ClientEnvironment, 'steps' | 'budget'> & { readonly config: Pick<ResolvedConfig, 'timeout'> };

/**
 * The step builder over one locator engine: the attempt's own, or one
 * screen's (`LocatorEngine.onScreen`), whose calls then name that screen.
 * Timeouts are read per call, so the defaults `launch({ timeout })` sets
 * apply to every member.
 */
export function engineStepFactory(environment: StepEnvironment, engine: LocatorEngine): EngineStepFactory {
  return <Args extends unknown[], Result>(options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) => {
    const { name } = options;
    if (typeof name !== 'string' || !STEP_NAME_PATTERN.test(name)) {
      throw new ConfigurationError('INVALID_CONFIG', `step names an API as dotted lower-camel identifiers, such as browser.goto; got ${JSON.stringify(name)}`);
    }
    if (typeof run !== 'function') throw new ConfigurationError('INVALID_CONFIG', `step ${name} must be given the function it runs`);
    const kind = options.kind ?? 'resource';
    return (...args: Args): Promise<Result> => {
      const label = options.label?.(...args) ?? '';
      const viewport = snapshotViewport(options, args);
      return environment.steps.run(kind, name, label, () => {
        const body = async (): Promise<Result> => {
          const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
          const timeoutMs = declared === false ? false : resolvedBudget(declared, engine, environment, name);
          const operation = engine.operation(timeoutMs === false ? undefined : timeoutMs);
          const { call, done } = engineCall(timeoutMs === false ? { ...operation, timeoutMs: environment.budget.deadline.remaining() } : operation);
          try {
            const running = run(call, ...args);
            const result = await (timeoutMs === false ? running : withTimeout(running, timeoutMs, () => new TestError('ACTION_FAILED', `${name} exceeded its timeout of ${timeoutMs}ms`)));
            if (viewport !== undefined) environment.steps.attachViewport(viewport);
            return result;
          } finally {
            done();
          }
        };
        return withAbort(() => translated(label === '' ? name : `${name} ${label}`, body), environment.budget.signal, () => new TestError('CANCELLED', `${name} cancelled`));
      }, { verifies: options.verifies ?? kind === 'assertion' });
    };
  };
}

/** Copy only the fields a report can carry. Optional metadata must not change the step's outcome. */
function snapshotViewport<Args extends unknown[]>(options: EngineStepOptions<Args>, args: Args) {
  try {
    const viewport = options.viewport?.(...args);
    if (viewport === undefined) return undefined;
    const { width, height, scale } = viewport;
    if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) return undefined;
    if (!Number.isFinite(scale) || scale <= 0) return undefined;
    return { width, height, scale };
  } catch {
    // The engine still gets to validate the arguments and report its own error.
    return undefined;
  }
}

/** The budget a step's `timeout` names, in milliseconds. */
function resolvedBudget(
  declared: Exclude<EngineStepBudget, false> | undefined,
  engine: LocatorEngine,
  environment: StepEnvironment,
  name: string,
): number {
  switch (declared) {
    case undefined:
    case 'action':
      return engine.actionTimeout;
    case 'assertion':
      return engine.assertionTimeout;
    case 'test': {
      // A session with no deadline, such as one `launch()` opened, would let a wait with no timeout of its own run for weeks.
      const remaining = environment.budget.deadline.remaining();
      return Number.isFinite(remaining) ? remaining : engine.actionTimeout;
    }
    case 'lifecycle':
    case 'navigation': {
      const navigation = declared === 'navigation' ? engine.navigationTimeout : undefined;
      return Math.min(navigation ?? engine.lifecycleTimeout ?? environment.config.timeout, Math.max(0, environment.budget.deadline.remaining()));
    }
    default:
      return stepTimeout(declared, name) ?? engine.actionTimeout;
  }
}

/**
 * Runs one step body and maps an `EngineError` it rejects with onto the
 * runner taxonomy, as every other engine surface is mapped: a member that
 * lost its handle throws `INVALID_STATE`, which a test reads as
 * `APP_NOT_OPEN`. Anything else is rethrown as the body threw it. `call`
 * names the step and its label, so a timeout says what it waited for.
 */
async function translated<T>(call: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (cause) {
    throw asEngineError(cause) === undefined ? cause : translateEngineError(cause, ` in ${call}`);
  }
}
