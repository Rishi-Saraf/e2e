/**
 * The standalone workers: one `launch()` keeps alive under the contexts it
 * opens, any number at once (`openCoreHost`), and one that serves a single
 * attempt and closes with it (`openSingleAttempt`), as a context
 * `launch()` makes (`made-contexts.ts`) and an `e2e mcp` session
 * (`mcp/attempt.ts`) open. What differs by kind is a `WorkerPolicy`.
 */

import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { DebugTrace } from '../internal/debug.ts';
import { classifyError, InfrastructureError, serializeError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { WorkerEngine, type WorkerEngineOptions } from './worker-engine.ts';
import type { SessionEvent } from '../engine/session.ts';
import type { AppProcesses } from './managed-process.ts';
import { outputLayout } from './output.ts';
import type { ProcessPool } from './process-pool.ts';
import { PreparedEngines, startDeclaredProcesses, type ProcessHooks } from './provision.ts';
import { processSecrets } from './secrecy.ts';
import { SessionStore } from './sessions.ts';
import {
  checkStandaloneOptions, launchAttempt, type AttemptPolicy, type AttemptWorker, type StandaloneAttempt, type StandaloneSessionOptions,
} from './standalone-attempt.ts';

export interface StandaloneHostOptions {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  /** The environment the target's app commands start with; an engine reads `process.env` itself. */
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly processes?: ProcessPool | undefined;
  /**
   * Service values passed to `app.command.env` as `services` and exposed by
   * the `services` fixture. Empty unless set.
   */
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  readonly notice?: (target: string, message: string, level?: 'info' | 'warning') => void;
  /** A program's own ear on each handle the worker opens, but for notices, which go to `notice`; see `HandleSessionOptions.onEvent`. */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
  readonly debug?: DebugTrace;
  /** See `WorkerEngineOptions.holdSecrets`. */
  readonly holdSecrets?: ((release: () => void) => void) | undefined;
}

/** The worker of `launch()`: attempts beside each other, until it closes. */
export interface StandaloneHost {
  /** Opens one more attempt on the worker, beside any already open. */
  openAttempt(options: StandaloneSessionOptions): Promise<StandaloneAttempt>;
  close(): Promise<readonly SerializedError[]>;
}

export type ContextAttempt = Pick<SingleAttempt, 'attempt' | 'close'>;

/**
 * A test can open another handle directly on its worker. An independently
 * configured engine needs its own prepare/start/dispose scope instead.
 */
export async function openContextAttempt(
  worker: WorkerEngine,
  host: StandaloneHostOptions,
  session: StandaloneSessionOptions,
  policy: AttemptPolicy,
): Promise<ContextAttempt> {
  const { config, target, signal } = host;
  if (target.name !== worker.target.name || target.engine !== worker.target.engine) {
    return openSingleAttempt(host, session, { ...policy, engine: (options) => new WorkerEngine(options) });
  }
  checkStandaloneOptions({ signal }, session);
  const attempt = await launchAttempt({
    config, target, runId: worker.runId, executor: worker, resultsDir: outputLayout(config.output).results, debug: worker.debug, signal,
  }, policy, { ...session, holdSecrets: host.holdSecrets }, async () => {});
  // closeGuestSession ends the handle. The runner owns the worker.
  return { attempt, close: async () => [] };
}

/** One attempt on a worker of its own, closed together. */
export interface SingleAttempt<Engine extends WorkerEngine = WorkerEngine> {
  readonly attempt: StandaloneAttempt;
  /** The worker's engine, as its policy made it. */
  readonly engine: Engine;
  /** Closes the attempt, then the worker; returns every failure both found. Idempotent. */
  close(): Promise<readonly SerializedError[]>;
}

/**
 * What a kind of worker adds: what runs its sessions. Any number of workers may share one engine instance: each
 * drives its own worker scope (`Engine.start`).
 */
export interface WorkerPolicy<Engine extends WorkerEngine = WorkerEngine> extends AttemptPolicy {
  /** The worker's engine, given where its results go. */
  engine(options: WorkerEngineOptions & { readonly artifactsRoot: string }): Engine;
}

/** A worker that is prepared, has its app processes up, and has started its engine's worker scope. */
interface StartedWorker<Engine extends WorkerEngine> {
  readonly worker: AttemptWorker;
  readonly engine: Engine;
  /** Aborts the worker's signal, and with it every attempt's. */
  readonly end: AbortController;
  /** Every failure found so far, cleanup ones included. */
  readonly errors: SerializedError[];
  /** Releases every owner once, in order; later calls share the first. */
  teardown(): Promise<void>;
}

/**
 * An `@e2e-dev/core` host: a worker whose sessions publish no attempt to
 * `globalThis` and hold no process-wide secret registry, so any number of
 * hosts coexist in one process, on one engine instance or several. Its
 * artifact folders are named after `hostId`, never the target, whose name is
 * the platform an engine reports, and a platform can be a secret's value.
 */
export async function openCoreHost(options: StandaloneHostOptions & { readonly hostId: string }): Promise<StandaloneHost> {
  const policy: WorkerPolicy = {
    engine: (engineOptions) => new WorkerEngine(engineOptions),
    identity: (attemptId) => ({ testId: `core:${attemptId}`, segments: ['core', `host-${options.hostId}-${attemptId}`] }),
  };
  return hostOn(await startWorker(options, policy), policy);
}

/**
 * Opens one attempt on a worker of its own: prepares, starts app processes,
 * starts the worker, and launches the attempt. A launch that fails tears the
 * worker down before it rejects.
 */
export async function openSingleAttempt<Engine extends WorkerEngine>(
  hostOptions: StandaloneHostOptions,
  sessionOptions: StandaloneSessionOptions,
  policy: WorkerPolicy<Engine>,
): Promise<SingleAttempt<Engine>> {
  const started = await startWorker(hostOptions, policy);
  let attemptClosed = false;
  let attempt: StandaloneAttempt;
  try {
    checkStandaloneOptions(started.worker, sessionOptions);
    attempt = await launchAttempt(started.worker, policy, sessionOptions, async ({ launchErrors }) => {
      attemptClosed = true;
      started.errors.push(...launchErrors ?? []);
    });
  } catch (cause) {
    started.end.abort();
    await started.teardown();
    throw cause;
  }
  let closing: Promise<readonly SerializedError[]> | undefined;
  const close = (): Promise<readonly SerializedError[]> => {
    closing ??= (async () => {
      started.end.abort();
      // An attempt its owner closed already returned its failures there.
      if (!attemptClosed) started.errors.push(...await attempt.close());
      await started.teardown();
      return started.errors;
    })();
    return closing;
  };
  return { attempt, engine: started.engine, close };
}

/** Prepares, starts app processes, and starts one worker of the policy's kind. */
async function startWorker<Engine extends WorkerEngine>(options: StandaloneHostOptions, policy: WorkerPolicy<Engine>): Promise<StartedWorker<Engine>> {
  const { config, target } = options;
  const end = new AbortController();
  const signal = AbortSignal.any([options.signal, end.signal]);
  const debug = options.debug ?? new DebugTrace(false);
  const notice = (targetName: string, message: string, level?: 'info' | 'warning'): void => {
    options.notice?.(processSecrets.redact(targetName), processSecrets.redact(message), level);
  };
  const runId = uuidv7();
  const engines = new PreparedEngines();
  const layout = outputLayout(config.output);
  const sessionStore = SessionStore.create(runId, layout.sessions);
  const errors: SerializedError[] = [];
  const failure = (cause: unknown): void => {
    errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  };
  let processes: AppProcesses | undefined;
  let engine: Engine | undefined;
  let tearingDown: Promise<void> | undefined;
  const teardown = (): Promise<void> => {
    tearingDown ??= (async () => {
      try {
        await engine?.dispose();
        errors.push(...(engine?.collectedRunErrors().map((error) => error.error) ?? []));
      } catch (cause) { failure(cause); }
      try {
        await engines.dispose({ timeoutMs: config.cleanupTimeout, onFailure: failure });
      } catch (cause) { failure(cause); }
      try { await processes?.stop(failure); } catch (cause) { failure(cause); }
      try { sessionStore.cleanup(); } catch (cause) { failure(cause); }
    })();
    return tearingDown;
  };
  const cancelled = (): InfrastructureError => new InfrastructureError('CANCELLED', `opening a host on target "${target.name}" was cancelled`);
  try {
    const workers = await engines.prepare(target, 1, { runId, projectRoot: config.projectRoot, signal, headed: options.headed, notice });
    const hooks: ProcessHooks = {
      ci: config.ci,
      env: options.env,
      notice: (message: string) => notice('app', message),
      // A session on the dead process fails its next step; the notice says why, with recent output when the command sets `log`.
      commandExited: (_targets, cause) => notice('app', cause.message, 'warning'),
    };
    processes = await startDeclaredProcesses([target], config.projectRoot, hooks, signal, debug, { services: options.services, pool: options.processes });
    if (signal.aborted) throw cancelled();
    const worker = workers?.[0];
    engine = policy.engine({
      config, target, runId, artifactsRoot: layout.results, sessionStore, headed: options.headed,
      ...(worker === undefined ? {} : { worker }),
      interruptSignal: signal, debug, services: options.services, holdSecrets: options.holdSecrets,
      onEvent: (event) => {
        if (event.type === 'notice') notice(target.name, event.message);
        else options.onEvent?.(event);
      },
    });
    await engine.startWorkerOnce();
    if (signal.aborted) throw cancelled();
  } catch (cause) {
    end.abort();
    await teardown();
    for (const error of errors) notice(target.name, error.message);
    throw cause;
  }
  return {
    worker: { config, target, runId, executor: engine, resultsDir: layout.results, debug, signal },
    engine,
    end,
    errors,
    teardown,
  };
}

/**
 * The host over a started worker: attempts beside each other, until one
 * whose engine cleanup failed retires it. Its isolation is then uncertain,
 * so no later attempt opens; the ones open go on until they close.
 */
function hostOn(started: StartedWorker<WorkerEngine>, policy: WorkerPolicy): StandaloneHost {
  const { worker, end, errors, teardown } = started;
  /** Each attempt opening, as its launch; and each open one. */
  const opening = new Set<Promise<StandaloneAttempt>>();
  const live = new Set<StandaloneAttempt>();
  let retired = false;
  let closing: Promise<readonly SerializedError[]> | undefined;

  /** Cancels the launches before awaiting them, then ends the attempts before disposing their worker. */
  const close = (): Promise<readonly SerializedError[]> => {
    closing ??= (async () => {
      end.abort();
      await Promise.all([...opening].map((pending) => pending.catch(() => undefined)));
      await Promise.all([...live].map(async (attempt) => {
        try {
          errors.push(...await attempt.close());
        } catch (cause) {
          errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: worker.config.projectRoot, redact: processSecrets.redact }));
        }
      }));
      await teardown();
      return errors;
    })();
    return closing;
  };

  const openAttempt = (sessionOptions: StandaloneSessionOptions): Promise<StandaloneAttempt> => {
    if (closing !== undefined) return Promise.reject(new InfrastructureError('WORKER_PROTOCOL', 'the worker is closed'));
    if (retired) {
      return Promise.reject(new InfrastructureError('WORKER_PROTOCOL', "the worker is retired: a context's cleanup failed, so another context on it may not be isolated. Close the remaining contexts and launch again"));
    }
    try {
      checkStandaloneOptions(worker, sessionOptions);
    } catch (cause) { return Promise.reject(cause); }
    let opened: StandaloneAttempt | undefined;
    const pending = launchAttempt(worker, policy, sessionOptions, async ({ cleanup, launchErrors }) => {
      if (opened !== undefined) live.delete(opened);
      if (cleanup === 'complete') return;
      // Recorded before teardown counts its own failures, which alone decide engine reuse.
      errors.push(...launchErrors ?? []);
      retired = true;
      // The others open on the worker keep it until they close; with none, it is disposed of now.
      const others = live.size + opening.size - (opened === undefined ? 1 : 0);
      if (others > 0) return;
      end.abort();
      await teardown();
    });
    opening.add(pending);
    return pending.then(
      (attempt) => {
        opening.delete(pending);
        opened = attempt;
        live.add(attempt);
        return attempt;
      },
      (cause: unknown) => {
        opening.delete(pending);
        throw cause;
      },
    );
  };
  return { openAttempt, close };
}
