/**
 * A worker owns engine preparation, app processes and engine shutdown.
 * Its caller closes all sessions before closing the worker.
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
export interface WorkerScopeOptions {
  readonly onLaunchCleanupFailure?: (errors: readonly SerializedError[]) => void;
  readonly reservedResources?: readonly string[];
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
}

/** Resources acquired together for a standalone launch, a different test target or MCP. */
export interface WorkerScope<Engine extends WorkerEngine = WorkerEngine> {
  readonly engine: Engine;
  close(): Promise<readonly SerializedError[]>;
}

type EngineFactory<Engine> = (options: WorkerEngineOptions & { readonly artifactsRoot: string }) => Engine;

/** Starts one worker and rolls back partial setup before propagating a startup failure. */
export function openWorker(options: WorkerScopeOptions): Promise<WorkerScope>;
export function openWorker<Engine extends WorkerEngine>(options: WorkerScopeOptions, create: EngineFactory<Engine>): Promise<WorkerScope<Engine>>;
export async function openWorker(options: WorkerScopeOptions, create: EngineFactory<WorkerEngine> = (input) => new WorkerEngine(input)): Promise<WorkerScope> {
  const { config, target } = options;
  const end = new AbortController();
  const signal = AbortSignal.any([options.signal, end.signal]);
  const debug = options.debug ?? new DebugTrace(false);
  const notice = (targetName: string, message: string, level?: 'info' | 'warning'): void => {
    options.notice?.(processSecrets.redact(targetName), processSecrets.redact(message), level);
  };
  const runId = uuidv7();
  const engines = new PreparedEngines();
  if (options.reservedResources !== undefined) {
    engines.reservations.push({ engine: target.engine.name, ids: options.reservedResources });
  }
  const layout = outputLayout(config.output);
  const sessionStore = SessionStore.create(runId, layout.sessions);
  const errors: SerializedError[] = [];
  const failure = (cause: unknown): void => {
    errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  };
  let processes: AppProcesses | undefined;
  let engine: WorkerEngine | undefined;
  let closing: Promise<readonly SerializedError[]> | undefined;
  const close = (): Promise<readonly SerializedError[]> => {
    closing ??= Promise.resolve().then(async () => {
      end.abort();
      try {
        await engine?.dispose();
        errors.push(...(engine?.collectedRunErrors().map((error) => error.error) ?? []));
      } catch (cause) { failure(cause); }
      try {
        await engines.dispose({ timeoutMs: config.cleanupTimeout, onFailure: failure });
      } catch (cause) { failure(cause); }
      try { await processes?.stop(failure); } catch (cause) { failure(cause); }
      try { sessionStore.cleanup(); } catch (cause) { failure(cause); }
      return errors;
    });
    return closing;
  };
  const cancelled = (): InfrastructureError => new InfrastructureError('CANCELLED', `opening a host on target "${target.name}" was cancelled`);
  try {
    const workers = await engines.prepare(target, 1, { runId, projectRoot: config.projectRoot, signal, headed: options.headed, notice, reservedResources: options.reservedResources });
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
    engine = create({
      config, target, runId, reservations: engines.reservations, artifactsRoot: layout.results, sessionStore, headed: options.headed,
      ...(worker === undefined ? {} : { worker }),
      interruptSignal: signal, debug, services: options.services,
      onEvent: (event) => {
        if (event.type === 'notice') notice(target.name, event.message);
        else options.onEvent?.(event);
      },
    });
    await engine.startWorkerOnce();
    if (signal.aborted) throw cancelled();
  } catch (cause) {
    await close();
    if (errors.length > 0) options.onLaunchCleanupFailure?.(errors);
    for (const error of errors) notice(target.name, error.message);
    throw cause;
  }
  return { engine, close };
}
