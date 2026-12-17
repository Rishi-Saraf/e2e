/** Start the app commands shared by the runner and MCP. */
import { returnedEnv } from '../config/app.ts';
import type { ResolvedTarget } from '../config/project.ts';
import type { DebugTrace } from '@e2e-dev/core/lib/internal/debug';
import { ConfigurationError, errorMessage, InfrastructureError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { sleep } from '@e2e-dev/core/lib/internal/time';
import { portOf } from '@e2e-dev/core/lib/internal/urls';
import { declaredCommands } from './declared-processes.ts';
import { DEFAULT_STARTUP_TIMEOUT_MS, ManagedProcess, type AppProcesses, type ManagedProcessHooks } from './managed-process.ts';
import { UNSHARED, type ProcessPool } from './process-pool.ts';

/** The hooks the app commands report through; a run narrates each as a setup step. */
export interface ProcessHooks extends Omit<ManagedProcessHooks, 'unexpectedExit'> {
  /** An owned app command exited; every declaring target depends on it. */
  readonly commandExited?: (targetNames: readonly string[], cause: InfrastructureError) => void;
}

/** The values each target's `env` function reads, and the pool that starts or shares each app command. */
type DeclaredProcessOptions = {
  readonly services?: ((target: ResolvedTarget) => Readonly<Record<string, unknown>>) | undefined;
  readonly pool?: ProcessPool | undefined;
};

/** The `services` of a call that passes none. */
const NO_SERVICES: Readonly<Record<string, unknown>> = Object.freeze({});

/**
 * Starts every distinct app command the targets declare, in target order,
 * deduplicated across targets (two browsers on one dev server share one
 * process). Any `env` functions run first, each with the target's
 * `services`, and their returned variables replace the functions in each
 * command. `pool`
 * decides whether each is started for this call or shared with others that
 * declare it. Nothing more is acquired once `signal` aborted; what was
 * acquired is returned for release either way.
 */
export async function startDeclaredProcesses(
  targets: readonly ResolvedTarget[],
  projectRoot: string,
  hooks: ProcessHooks,
  signal: AbortSignal,
  debug: DebugTrace,
  { services = () => NO_SERVICES, pool = UNSHARED }: DeclaredProcessOptions = {},
): Promise<AppProcesses> {
  const held: AppProcesses[] = [];
  const processes: AppProcesses = {
    async stop(onFailure) {
      for (const unit of held.splice(0).toReversed()) await unit.stop(onFailure);
    },
  };
  // A cleanup failure after a failed start is a notice at most: the startup failure is the one reported.
  const onCleanupFailure = (failure: unknown): void => hooks.notice?.(`cleanup after a failed start: ${String(failure)}`);

  // Only await when a target has an `env` function. Otherwise, startup
  // reaches `pool.acquire` in the same tick, so an immediate abort still
  // ends the wait there with `CANCELLED`.
  const envs = targets.some((target) => typeof target.app.command?.env === 'function')
    ? await commandEnvs(targets, services, signal)
    : new Map<string, Readonly<Record<string, string>>>();

  if (envs === undefined) {
    return processes;
  }

  try {
    for (const { label, command, readyUrl, key, targetNames } of declaredCommands(targets, envs)) {
      if (signal.aborted) {
        return processes;
      }

      const start = async (scope: AbortSignal, exited: () => void): Promise<AppProcesses> => {
        const app = new ManagedProcess(label, command, projectRoot, { readyUrl }, {
          ...hooks,
          ready: (readyLabel, url, durationMs, reused) => {
            // A process the runner didn't start keeps the environment it was
            // started with, so the variables the env function returned never
            // reach it, and a service on a new port goes unseen by the app.
            if (reused && targetNames.some((name) => envs.has(name))) {
              hooks.notice?.(`${label}: the process at ${readyUrl} didn't get the variables from the target's env function. Restart it with them, or give fixed ports to the services it uses`);
            }

            hooks.ready?.(readyLabel, url, durationMs, reused);
          },
          unexpectedExit: (cause) => {
            // The pool lets go first, so an attempt opened on hearing of the exit starts the command afresh.
            exited();
            hooks.commandExited?.(targetNames, cause);
          },
        });

        const stop: AppProcesses['stop'] = async (onFailure) => {
          try {
            await app.stop();
          } catch (cause) {
            onFailure(cause);
          }
        };

        try {
          await debug.time(`app.start(${label})`, () => app.start(scope));
        } catch (cause) {
          await stop(onCleanupFailure);
          throw cause;
        }

        return { stop };
      };

      held.push(await pool.acquire(`${projectRoot}\0command:${key}`, start, signal));
    }

    return processes;
  } catch (cause) {
    // A process that failed to start must not leave the earlier ones running.
    await processes.stop(onCleanupFailure);
    throw cause;
  }
}

/** Sentinel returned when the runner stops waiting for an `env` function. */
const STOPPED = Symbol('stopped');

/** One call of an `env` function, shared by every target that names it and sees the same services. */
type EnvCall = {
  readonly result: Promise<unknown>;
  readonly startedAt: number;
  settledAt?: number;
};

/**
 * Starts one call of an `env` function. A config or infrastructure error the
 * function throws keeps its code. Any other error becomes `INVALID_CONFIG`,
 * since the `env` function is setup code: that includes a test error, like a
 * service call passed a value it can't copy, and an error from a service call
 * (copied back without its code).
 */
function startEnvCall(call: () => unknown, label: string): EnvCall {
  // Run inside `then` so synchronous throws and rejections take the same error path.
  const result = Promise.resolve()
    .then(call)
    .catch((cause: unknown) => {
      throw isE2EError(cause) && cause.category !== 'test' ? cause : new ConfigurationError('INVALID_CONFIG', `${label}.env threw: ${errorMessage(cause)}`, { cause });
    });

  const entry: EnvCall = { result, startedAt: Date.now() };

  const settle = (): void => {
    entry.settledAt = Date.now();
  };

  void result.then(settle, settle);

  return entry;
}

/**
 * Calls each target's `app.command.env` function with the target's
 * `services`. Each distinct function runs once for each `services` object,
 * so targets that share a function and see the same services share its
 * result. Returned objects are validated like static `env` objects, with
 * `{port}` expanded to each target URL's port.
 *
 * The promise resolves to a map of target names to variables, or
 * `undefined` if `signal` aborts. If a function doesn't return within its
 * command's `startupTimeout`, startup fails with `APP_UNREACHABLE`.
 */
async function commandEnvs(
  targets: readonly ResolvedTarget[],
  services: (target: ResolvedTarget) => Readonly<Record<string, unknown>>,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, Readonly<Record<string, string>>> | undefined> {
  // Each call keeps when it started and when it settled, so every target
  // sharing it is held to its own `startupTimeout` from the start, whatever
  // order the targets come in.
  const calls = new Map<unknown, Map<object, EnvCall>>();
  const envs = new Map<string, Readonly<Record<string, string>>>();

  for (const target of targets) {
    if (signal.aborted) {
      return undefined;
    }

    const { command, readyUrl, base } = target.app;
    const env = command?.env;

    if (command === undefined || readyUrl === undefined || typeof env !== 'function') {
      continue;
    }

    const label = `target "${target.name}" app.command`;
    const values = services(target);
    const byServices = calls.get(env) ?? new Map<object, EnvCall>();
    const call = byServices.get(values) ?? startEnvCall(() => env({ services: values }), label);

    byServices.set(values, call);
    calls.set(env, byServices);

    const timeoutMs = command.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const waiting = new AbortController();
    let outcome: { readonly value: unknown } | { readonly cause: unknown } | typeof STOPPED;

    try {
      outcome = await Promise.race([
        call.result.then((value) => ({ value }), (cause: unknown) => ({ cause })),
        sleep(Math.max(0, call.startedAt + timeoutMs - Date.now()), AbortSignal.any([signal, waiting.signal]))
          .catch(() => undefined)
          .then((): typeof STOPPED => STOPPED),
      ]);
    } finally {
      waiting.abort();
    }

    // The function can't be cancelled, so any eventual result is ignored.
    if (signal.aborted) {
      return undefined;
    }

    // A call an earlier target waited on may have settled after this
    // target's own budget ran out.
    if (outcome === STOPPED || (call.settledAt !== undefined && call.settledAt - call.startedAt > timeoutMs)) {
      throw new InfrastructureError('APP_UNREACHABLE', `${label}.env didn't return within ${timeoutMs} ms`);
    }

    if ('cause' in outcome) {
      throw outcome.cause;
    }

    envs.set(target.name, returnedEnv(outcome.value, label, base === undefined ? undefined : portOf(base)));
  }

  return envs;
}
