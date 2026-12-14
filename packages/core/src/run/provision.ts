/**
 * What a run and a standalone attempt both do before the first engine
 * session: run the engines' `prepare` hooks and start the app commands the
 * targets declare.
 * One owner, so the dev-loop session (`e2e mcp`) and a test run can never
 * provision differently.
 */

import { engineApp, returnedEnv } from '../config/app.ts';
import type { ResolvedTarget } from '../config/resolve.ts';
import { EngineError } from '../engine/contract.ts';
import type { EngineDisposeOptions } from '../engine/index.ts';
import type { DebugTrace } from '../internal/debug.ts';
import { ConfigurationError, errorMessage, InfrastructureError, isE2EError, translateProvisioningError } from '../internal/errors.ts';
import { validateJsonEntries } from '../internal/json-value.ts';
import { Deadline, MAX_TIMER_MS, sleep } from '../internal/time.ts';
import { portOf } from '../internal/urls.ts';
import { isRetryMode, pairRecording, type RecordingKind } from '../internal/recording-modes.ts';
import type { RecordingMode } from '../types.ts';
import { declaredCommands } from './declared-processes.ts';
import { DEFAULT_STARTUP_TIMEOUT_MS, ManagedProcess, type AppProcesses, type ManagedProcessHooks } from './managed-process.ts';
import { UNSHARED, type ProcessPool } from './process-pool.ts';

/** What grading reads of one test-target pair a run selected. */
export interface GradedPair {
  readonly disposition: string;
  readonly target: ResolvedTarget;
  readonly test: { readonly titlePath: readonly string[]; readonly file: string };
  readonly options: { readonly trace: RecordingMode | undefined; readonly video: RecordingMode | undefined; readonly retries: number };
}

/**
 * The plan-time notices about what the run asked for and will not capture:
 * one per kind when tests that would capture it run under a retry mode with
 * no retries, so no attempt of theirs does. Whether a handle records video
 * is known only once it opens, so a video a handle cannot record is skipped
 * then, or refused when a target or test set it. `explore` is a run of one
 * attempt no config can retry, so its notice says to pass the flag instead
 * of setting retries.
 */
export function recordingNotices(
  perTarget: readonly { readonly target: ResolvedTarget; readonly pairs: readonly GradedPair[] }[],
  options: { readonly explore?: boolean } = {},
): string[] {
  const trace = retryOnlyNotice('trace', perTarget, options.explore === true);
  const video = retryOnlyNotice('video', perTarget, options.explore === true);
  return [...(trace === undefined ? [] : [trace]), ...(video === undefined ? [] : [video])];
}

/**
 * The notice for one kind when tests run under a retry mode with
 * `retries: 0`: no attempt of theirs captures one. Undefined when no such
 * test runs.
 */
function retryOnlyNotice(
  kind: RecordingKind,
  perTarget: readonly { readonly target: ResolvedTarget; readonly pairs: readonly GradedPair[] }[],
  explore: boolean,
): string | undefined {
  const modes = new Set<string>();
  let uncaptured = 0;
  for (const { pairs } of perTarget) {
    for (const pair of pairs) {
      const { mode } = pairRecording(pair, kind);
      if (pair.disposition !== 'run' || !isRetryMode(mode) || pair.options.retries > 0) continue;
      modes.add(`'${mode}'`);
      uncaptured += 1;
    }
  }
  if (uncaptured === 0) return undefined;
  const plural = kind === 'trace' ? 'traces' : 'videos';
  const asked = `${kind}: ${[...modes].join(' and ')} records retries only`;
  if (explore) return `${asked}, and explore runs its goal once, so no ${plural} will be recorded; pass --${kind} on`;
  const tests = uncaptured === 1 ? 'test runs' : 'tests run';
  return `${asked}, and ${uncaptured} ${tests} with retries: 0, so no ${plural} will be recorded for ${uncaptured === 1 ? 'it' : 'them'}; set retries, or ${kind}: 'on'`;
}

export interface EngineReservations {
  readonly engine: string;
  readonly ids: readonly string[];
}

export interface PrepareScope {
  readonly reservedResources?: readonly string[] | undefined;
  readonly runId: string;
  /** The config's directory, where an engine resolves a relative option (a build path). */
  readonly projectRoot: string;
  readonly signal: AbortSignal;
  /** Whether the run asked for a visible surface, so a hook provisions for the browser it will launch. */
  readonly headed: boolean;
  /** Where a hook's progress lines go, under the target they concern. */
  readonly notice: (targetName: string, line: string) => void;
}

export interface PreparedDisposeScope {
  /** The cleanup budget every prepared target shares. */
  readonly timeoutMs: number;
  /** Takes every failure; none skips another target's release. */
  readonly onFailure: (cause: unknown) => void;
}

/** What `Engine.prepare` provisioned for one target, kept until the run ends. */
interface PreparedTarget {
  readonly target: ResolvedTarget;
  dispose(options: EngineDisposeOptions): Promise<void>;
}

/**
 * The prepare/dispose pairing of a run or a standalone attempt, in one place:
 * every target whose `prepare` returned a `dispose` gets it called, whatever
 * happened in between. A `prepare` that throws part-way rolls back its own
 * partial leases. Both entry points hold one of these instead of re-deriving
 * the protocol.
 */
export class PreparedEngines {
  private readonly prepared: PreparedTarget[] = [];
  readonly reservations: EngineReservations[] = [];

  /**
   * Runs one target's `prepare` hook for at most `maxWorkers` workers,
   * streaming its progress lines as notices, and returns the `WorkerData`
   * entry of each worker it can serve, at most `maxWorkers` of them.
   * Undefined when the engine declares no hook or hands over no entries:
   * the worker count is then the run's own. Callers run targets in turn:
   * two engines provisioning the same toolchain would race, and the notices
   * of one download read better than two interleaved.
   */
  async prepare(target: ResolvedTarget, maxWorkers: number, scope: PrepareScope): Promise<readonly unknown[] | undefined> {
    const engine = target.engine;
    if (engine.prepare === undefined) return undefined;
    const label = ` while preparing engine ${engine.name} for target "${target.name}"`;
    let result: unknown;
    try {
      result = await engine.prepare({
        runId: scope.runId,
        targetName: target.name,
        app: engineApp(target.app),
        projectRoot: scope.projectRoot,
        headed: scope.headed,
        ...(scope.reservedResources === undefined ? {} : { reservedResources: scope.reservedResources }),
        maxWorkers,
        signal: scope.signal,
        onEvent: (event) => scope.notice(target.name, event.message),
      });
    } catch (cause) {
      throw translateProvisioningError(cause, label);
    }
    const { dispose, workers, reservedResources, problem } = parsePrepareResult(result);
    // Registered before any problem is thrown: what the hook provisioned is in `prepared`, which the run disposes.
    if (dispose !== undefined) this.prepared.push({ target, dispose });
    if (problem !== undefined) throw translateProvisioningError(new EngineError('ENGINE_FAILURE', problem, { retryable: false }), label);
    if (reservedResources !== undefined) this.reservations.push({ engine: engine.name, ids: reservedResources });
    if (workers === undefined) return undefined;
    const slots = Math.max(1, maxWorkers);
    if (workers.length > slots) {
      const asked = `${String(slots)} worker${slots === 1 ? '' : 's'}`;
      scope.notice(target.name, `engine ${engine.name} prepared ${String(workers.length)} worker entries for at most ${asked}; the run uses the first ${String(slots)}`);
    }
    return workers.slice(0, slots);
  }

  /**
   * Disposes what every prepared target provisioned, all at once under one
   * cleanup deadline: releases are independent, and a run should not wait
   * one budget per target. Each is never cancelled by an interrupt; its
   * signal aborts at the deadline, and one that ignores it is abandoned with
   * `CLEANUP_TIMEOUT` shortly after.
   */
  async dispose(scope: PreparedDisposeScope): Promise<void> {
    const deadline = new Deadline(scope.timeoutMs);
    await Promise.all(
      this.prepared.splice(0).map(async ({ target, dispose }) => {
        const label = `releasing what engine ${target.engine.name} prepared for target "${target.name}"`;
        try {
          const timeoutMs = deadline.remaining();
          await disposeWithin(timeoutMs, label, (signal) => dispose({ signal, timeoutMs }));
        } catch (cause) {
          scope.onFailure(translateProvisioningError(cause, ` while ${label}`));
        }
      }),
    );
  }
}

/** How long a `dispose` whose signal aborted at the deadline gets to settle with its own failure. */
const DISPOSE_GRACE_MS = 100;

/**
 * Runs `run` with a signal that aborts after `timeoutMs`, or as soon as
 * `run` rejects so work it started beside the failure stops. A `run` that
 * settles on the abort reports its own failure (the leases still pending,
 * say); one that ignores it is abandoned with `CLEANUP_TIMEOUT` once
 * `DISPOSE_GRACE_MS` more have passed.
 */
async function disposeWithin(timeoutMs: number, label: string, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const budget = new AbortController();
  // A `then`, so a `run` that throws before its first await is a rejection like any other.
  const running = Promise.resolve().then(() => run(budget.signal));
  running.catch(() => budget.abort());
  if (timeoutMs === Number.POSITIVE_INFINITY) return running;
  const timedOut = (): InfrastructureError => new InfrastructureError('CLEANUP_TIMEOUT', `${label} timed out`);
  let timer: NodeJS.Timeout | undefined;
  const abandoned = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // The reason a cooperative `run` rethrows (`signal.throwIfAborted()`), so it reports the timeout too.
      budget.abort(timedOut());
      timer = setTimeout(() => reject(timedOut()), DISPOSE_GRACE_MS);
    }, Math.min(timeoutMs, MAX_TIMER_MS));
  });
  try {
    await Promise.race([running, abandoned]);
  } finally {
    clearTimeout(timer);
    // Abandoned when the grace ran out: its late failure is nobody's to report.
    running.catch(() => undefined);
  }
}

/** What one `prepare` returned, read field by field: its `dispose` bound to it, its worker entries, or what is wrong with them. */
interface ParsedPrepareResult {
  readonly dispose?: PreparedTarget['dispose'];
  readonly workers?: readonly unknown[];
  readonly reservedResources?: readonly string[];
  readonly problem?: string;
}

/**
 * Reads `{ workers?, reservedResources?, dispose? }` off what an engine's `prepare` returned.
 * A `dispose` is kept whatever else is wrong, so what the hook provisioned
 * is still released. Every worker entry, holes included, must be JSON: it
 * crosses to a worker process in `e2e run`, and `launch()` holds it to the
 * same rule, so an engine fails alike in both.
 */
function parsePrepareResult(result: unknown): ParsedPrepareResult {
  if (result === undefined) return {};
  const shape = 'prepare() must return { workers?, reservedResources?, dispose? }, workers an array';
  if (typeof result !== 'object' || result === null) return { problem: shape };
  const { workers, reservedResources, dispose: hook } = result as { readonly workers?: unknown; readonly reservedResources?: unknown; readonly dispose?: unknown };
  const kept = typeof hook === 'function' ? { dispose: (options: EngineDisposeOptions) => (hook as PreparedTarget['dispose']).call(result, options) } : {};
  if ((hook !== undefined && typeof hook !== 'function') || (workers !== undefined && !Array.isArray(workers))) return { ...kept, problem: shape };
  if (reservedResources !== undefined && (!Array.isArray(reservedResources) || Array.from(reservedResources).some((id) => typeof id !== 'string' || id.length === 0))) {
    return { ...kept, problem: 'prepare() reservedResources must be an array of non-empty strings' };
  }
  const prepared = reservedResources === undefined ? kept : { ...kept, reservedResources: [...reservedResources] };
  if (workers === undefined) return prepared;
  if (workers.length === 0) return { ...kept, problem: 'prepare() returned no worker entry: the run has nothing to start a worker with' };
  try {
    validateJsonEntries(workers, (index) => `prepare() worker entry ${index}`);
  } catch (cause) {
    return { ...kept, problem: errorMessage(cause) };
  }
  return { ...prepared, workers };
}

/** The hooks the app commands report through; a run narrates each as a setup step. */
export interface ProcessHooks extends Omit<ManagedProcessHooks, 'unexpectedExit'> {
  /** An owned app command exited; every declaring target depends on it. */
  readonly commandExited?: (targetNames: readonly string[], cause: InfrastructureError) => void;
}

/** The values `env` functions read, and the pool that starts or shares each app command. */
type DeclaredProcessOptions = {
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  readonly pool?: ProcessPool | undefined;
};

/**
 * Starts every distinct app command the targets declare, in target order,
 * deduplicated across targets (two browsers on one dev server share one
 * process). Any `env` functions run first with `services`, and their
 * returned variables replace the functions in each command. `pool`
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
  { services = {}, pool = UNSHARED }: DeclaredProcessOptions = {},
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

/** One call of an `env` function, shared by every target that names it. */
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
 * Calls each target's `app.command.env` function with `services`.
 * Each distinct function runs once, so targets that share a function share
 * its result. Returned objects are validated like static `env` objects,
 * with `{port}` expanded to each target URL's port.
 *
 * The promise resolves to a map of target names to variables, or
 * `undefined` if `signal` aborts. If a function doesn't return within its
 * command's `startupTimeout`, startup fails with `APP_UNREACHABLE`.
 */
async function commandEnvs(
  targets: readonly ResolvedTarget[],
  services: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, Readonly<Record<string, string>>> | undefined> {
  // Each call keeps when it started and when it settled, so every target
  // sharing it is held to its own `startupTimeout` from the start, whatever
  // order the targets come in.
  const calls = new Map<unknown, EnvCall>();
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
    const call = calls.get(env) ?? startEnvCall(() => env({ services }), label);

    calls.set(env, call);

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
