/**
 * `launch` from `@e2e-dev/core`: drive a browser or a device from plain code,
 * with no test runner, config file, or report. It prepares the engine,
 * starts one worker scope, and opens the first context on it; `create()`
 * opens more beside it, any number at once, on the same worker.
 */

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { createAgentCacheContext, settleStagedTraces } from '../cache/context.ts';
import { storedRecordingsFor, type StoredRecordings } from '../cache/rekeyed.ts';
import { checkPlainTools } from '../config/agent.ts';
import { envName } from '../config/secrets.ts';
import { resolveConfig, type ResolvedConfig } from '../config/resolve.ts';
import { isEngineHandle } from '../engine/manifest.ts';
import type { SessionEvent } from '../engine/session.ts';
import { tell } from '../engine/session-routes.ts';
import { classifyErrors, classifyError, serializeError, ConfigurationError, E2EError, InfrastructureError, TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { NEVER_ABORTS, waitAtMost } from '../internal/time.ts';
import { createAgentFixture } from '../agent/index.ts';
import { createLaunchedContext } from '../run/context.ts';
import { createClientRuntime } from '../run/fixtures.ts';
import { lazily } from '../run/screen-lifecycle.ts';
import { openClientSession } from '../run/client-session.ts';
import { checkContextName, checkSignal, checkStorage } from '../run/context-options.ts';
import { createOutput, throwClosingErrors, type ClosingFailure, type LaunchOutput } from '../run/launch-resources.ts';
import { redactOpening } from '../run/redact-opening.ts';
import { processSecrets, registerProviderKeys, shareLaunchSecrets } from '../run/secrecy.ts';
import { targetIdentity } from '../run/sessions.ts';
import { restoredStorage, restorableStorage } from '../run/storage-blob.ts';
import { openWorker, type WorkerScope } from '../run/worker-scope.ts';
import { WorkerModels } from '../run/worker-models.ts';
import type { AppConfig, CacheConfig, CacheMode, SecretsConfig } from '../types.ts';
import type { AgentsConfig } from '../types/agent-config.ts';
import type { Context, ContextOptions, LaunchEngine } from '../types/context.ts';
import { FailureWatch } from './internals.ts';

export interface LaunchOptions {
  /** The app: `url` on a browser; `bundleId` or `appPath` on a device, and `linkBase` for `screen.navigate(path)` there. */
  readonly app?: AppConfig | undefined;
  /**
   * Secret values by name, at least 6 characters each. Read one with
   * `secrets.get(name)` and pass it to `fill`, `app.basicAuth`, or an
   * agent's params; an agent receives it by name only. The values are
   * redacted from what `screen.tree()` and the agent read, and from the
   * errors a context throws. A locator read such as `textContent()` returns
   * the page's text as it is. A value is a string or, as in `config.secrets`,
   * a function that returns one; given here, it wins over an
   * `E2E_SECRET_<NAME>` variable of the same name.
   */
  readonly secrets?: SecretsConfig | undefined;
  /** Storage `context.storage.get()` read on a context of the same engine and app, restored into the first context. */
  readonly storage?: Blob | undefined;
  /**
   * The agents `context.agent` runs, as `e2e.config.ts` declares them:
   * `{ default: { model } }`. The AI SDK loads on the first agent call, not
   * before.
   */
  readonly agents?: AgentsConfig | undefined;
  /** The replay cache of `agent.act`, as `e2e.config.ts` declares it; default `'off'`. */
  readonly cache?: CacheConfig | CacheMode | undefined;
  /** Shows the browser window; default false. Devices ignore it. */
  readonly headed?: boolean | undefined;
  /**
   * Default timeout of one operation in milliseconds: an action, a wait, a
   * read, `screen.navigate()` or `app.open()`, and the engine's start.
   * Without it an action, a wait, or a read gets 30000, a navigation or an
   * open 120000, and the engine's start 60000. An agent step has its own, `act`'s
   * `timeout`.
   */
  readonly timeout?: number | undefined;
  /** Cancels opening and operations on every context. Close each open context even after aborting. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Where screenshots, downloads, and recordings are written, from `cwd`.
   * Default: a fresh directory under the system temp directory, deleted
   * when the last context closes.
   */
  readonly artifactsDir?: string | undefined;
  /** The directory upload paths and relative files resolve against, `artifactsDir` and the cache directory included; default `process.cwd()`. */
  readonly cwd?: string | undefined;
  /**
   * What happened outside operations, on any context:
   * - `notice`: progress such as provisioning, downloads, device leases.
   * - `console`, `pageError`, `network`, `system`, `navigation`: what the app
   *   did on its own.
   * - `error`: a failure the engine met on a path no call awaited, such as a
   *   throwing route handler, as a copy without its `cause`. The context's
   *   dispose fails with it too, not the next call.
   *
   * Every event arrives with the secrets redacted, the `app.basicAuth`
   * password among them. What it throws is ignored.
   */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
}

const LAUNCH_OPTION_KEYS = ['app', 'secrets', 'storage', 'agents', 'cache', 'headed', 'timeout', 'signal', 'artifactsDir', 'cwd', 'onEvent'] as const;
const CREATE_OPTION_KEYS = ['name', 'storage', 'signal'] as const;
/** The finished steps a context keeps, what its agent reads as the steps before its own; a bot's context runs for days. */
const RETAINED_STEPS = 500;

/**
 * Launches `engine`: prepares it (a first-run browser download, a device
 * lease), starts one worker scope, and opens the first context on it.
 * Contexts may share one engine instance across `launch` calls: each call
 * starts its own scope. Close each context with `await using` or `close()`,
 * even inside a test. Its steps and videos stay out of the report.
 */
export function launch<Engine extends LaunchEngine>(engine: Engine, options?: LaunchOptions): Promise<Context<Engine>>;
export function launch(engine: LaunchEngine, options: LaunchOptions = {}): Promise<Context> {
  let checked: CheckedLaunch;
  try {
    checked = checkLaunch(engine, options);
  } catch (cause) {
    return Promise.reject(cause);
  }
  return launchFamily(engine, options, checked);
}

/** What `launch` reads off its arguments before it opens anything. */
interface CheckedLaunch {
  readonly timeout: number | undefined;
  readonly projectRoot: string;
  readonly artifactsDir: string | undefined;
  readonly storage: Blob | undefined;
}

function checkLaunch(engine: unknown, options: LaunchOptions): CheckedLaunch {
  if (!isEngineHandle(engine)) {
    const got = typeof engine === 'function' ? 'a function' : engine === null ? 'null' : typeof engine;
    throw new TestError('INVALID_ARGUMENT', `launch takes an engine as its first argument and got ${got}: call the engine's factory, such as launch(web()) with web from @e2e-dev/web/engine`);
  }
  rejectUnknownOptions('launch', options, LAUNCH_OPTION_KEYS);
  if (options.app !== undefined) checkLaunchApp(options.app);
  checkSignal('launch', options.signal);
  // Before anything is prepared: an aborted launch downloads no browser and leases no device.
  if (options.signal?.aborted === true) throw new E2EError('infrastructure', 'CANCELLED', 'launch was cancelled before it started');
  const timeout = options.timeout;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0)) {
    throw new TestError('INVALID_ARGUMENT', 'launch timeout must be a positive integer number of milliseconds');
  }
  return {
    timeout,
    // It throws for a `cwd` that is no path, or a working directory deleted under the process.
    projectRoot: path.resolve(options.cwd ?? process.cwd()),
    artifactsDir: options.artifactsDir,
    storage: checkStorage('launch', options.storage),
  };
}

/** Refuses an app `launch` cannot drive. The rest is the engine's `validate`'s to check, when the app is resolved. */
function checkLaunchApp(app: unknown): void {
  if (typeof app !== 'object' || app === null || Array.isArray(app)) {
    throw new TestError('INVALID_ARGUMENT', `launch app must be an object, got ${app === null ? 'null' : Array.isArray(app) ? 'an array' : typeof app}`);
  }
  const refused = ['command', 'readyUrl', 'environment'].find((key) => Object.hasOwn(app, key));
  if (refused === 'environment') throw new TestError('INVALID_ARGUMENT', 'launch app does not take environment: launch writes no report to label');
  if (refused !== undefined) throw new TestError('INVALID_ARGUMENT', `launch app does not take ${refused}: launch runs no app process, so start the app before launch()`);
}

/** The worker `launch` opened and what every context on it shares. */
interface Family {
  readonly worker: WorkerScope;
  readonly hostId: string;
  retired: boolean;
  readonly recordings: StoredRecordings | undefined;
  readonly timeout: number | undefined;
  readonly output: LaunchOutput;
  readonly withdrawSecrets: () => void;
  /** Each context holds the worker from the start of opening until its session finishes closing. */
  open: number;
  /** Cleanup failures from unsuccessful openings, reported when the last context closes. */
  readonly lostCleanups: ClosingFailure[];
}

interface ContextLifetime {
  /** Set as soon as the attempt opens, before the engine builds its context members. */
  closeAttempt?: () => Promise<ClosingFailure[]>;
  /** Shared by close(), async disposal and any reentrant close from an abort listener. */
  closing?: Promise<void>;
}

/** Opens the worker `launch` checked and its first context. */
async function launchFamily(engine: LaunchEngine, options: LaunchOptions, checked: CheckedLaunch): Promise<Context> {
  let worker: WorkerScope;
  const output = await createOutput(checked.artifactsDir === undefined ? undefined : path.resolve(checked.projectRoot, checked.artifactsDir), 'e2e-core-');
  /** Stops sharing the secrets with the contexts beside them; set once they are shared. */
  let withdrawSecrets = (): void => undefined;
  try {
    worker = await redactOpening(async () => {
      const env = process.env;
      // Before the engine prepares with it: a failure there can quote a key only this environment holds.
      registerProviderKeys(env);
      const secrets = options.secrets === undefined ? undefined : Object.fromEntries(
        Object.entries(options.secrets).map(([name, value]) => [name, value === undefined ? env[envName('E2E_SECRET', name)] : value]),
      );
      const resolved = resolveConfig(
        {
          targets: [{ engine, ...(options.app === undefined ? {} : { app: options.app }) }],
          trace: 'off',
          video: 'off',
          ...(secrets === undefined ? {} : { secrets }),
          cache: options.cache ?? 'off',
          ...(options.agents === undefined ? {} : { agents: options.agents }),
          ...(checked.timeout === undefined ? {} : { launchTimeout: checked.timeout, actionTimeout: checked.timeout, assertionTimeout: checked.timeout }),
        },
        { projectRoot: checked.projectRoot, env },
      );
      for (const [name, agent] of resolved.agents) {
        checkPlainTools(agent.tools, `agents.${name}`, (message) => new ConfigurationError('INVALID_CONFIG', message));
      }
      // Set past resolution, which keeps a run's output inside its project: a program's lives where it says.
      const config: ResolvedConfig = { ...resolved, output: output.dir };
      withdrawSecrets = shareLaunchSecrets(config.allSecrets);
      const target = config.targets[0]!;
      // Checked before the engine prepares, and again as it restores: an expired or mismatched Blob downloads no browser and leases no device.
      if (checked.storage !== undefined) restorableStorage('launch()', checked.storage, target);
      const listener = options.onEvent;
      // Wrapped once here, where the program's listener enters: a throw or a rejection of an async one is the program's.
      const onEvent = listener === undefined ? undefined : (event: SessionEvent) => tell(listener, event);
      return openWorker({
        config, target, env, headed: options.headed ?? false,
        signal: options.signal ?? NEVER_ABORTS,
        onEvent,
        ...(onEvent === undefined ? {} : { notice: (_target: string, message: string) => onEvent({ type: 'notice', message }) }),
      });
    });
  } catch (cause) {
    await output.remove();
    withdrawSecrets();
    throw cause;
  }
  const family: Family = {
    worker, output, withdrawSecrets, recordings: storedRecordingsFor(worker.engine.config.cache),
    // Artifact paths must not contain a platform name, which can itself be a secret.
    hostId: randomBytes(12).toString('hex'),
    timeout: checked.timeout, open: 0, retired: false, lostCleanups: [],
  };
  return openContext(family, { storage: checked.storage, api: 'launch()' });
}

/** Opens a sibling context on the same worker. */
function createSibling(family: Family, options: unknown): Promise<Context> {
  let storage: Blob | undefined;
  let signal: AbortSignal | undefined;
  let name: string | undefined;
  try {
    if (options !== undefined && (typeof options !== 'object' || options === null)) throw new TestError('INVALID_ARGUMENT', 'context.create() takes { name, storage, signal }');
    rejectUnknownOptions('context.create', options, CREATE_OPTION_KEYS);
    const givenName: unknown = options === undefined ? undefined : Reflect.get(options, 'name');
    if (givenName !== undefined) checkContextName(givenName, 'context.create()');
    name = givenName;
    if (options !== undefined) {
      storage = checkStorage('context.create()', Reflect.get(options, 'storage'));
      const givenSignal: unknown = Reflect.get(options, 'signal');
      checkSignal('context.create()', givenSignal);
      if (givenSignal?.aborted === true) throw new E2EError('infrastructure', 'CANCELLED', 'context.create() was cancelled before it started');
      signal = givenSignal;
    }
    if (storage !== undefined) restorableStorage('context.create()', storage, family.worker.engine.target);
  } catch (cause) {
    return Promise.reject(cause);
  }
  return openContext(family, { storage, signal, api: 'context.create()', name });
}

type Opening = ContextOptions & { readonly api: 'launch()' | 'context.create()' };

/** Keeps the worker alive through the entire opening, even if the caller of `create()` closes in the meantime. */
async function openContext(family: Family, options: Opening): Promise<Context> {
  const own: ContextLifetime = {};
  if (family.retired) throw new InfrastructureError('WORKER_PROTOCOL', "the worker is retired: a context's cleanup failed, so another context on it may not be isolated. Close the remaining contexts and launch again");
  family.open++;
  try {
    return await openSession(family, own, options);
  } catch (cause) {
    try {
      await closeContext(family, own, true);
    } catch (cleanup) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new AggregateError([cause, ...classifyErrors(cleanup)], `${options.api} failed, and so did closing what it opened: ${message}`, { cause: cleanup });
    }
    throw cause;
  }
}

/** Releases a context's share only after its calls, recordings and engine handle have settled. */
function closeContext(family: Family, own: ContextLifetime, failedToOpen = false): Promise<void> {
  // Publish before cancellation so a synchronous abort listener calling close() joins this close.
  own.closing ??= Promise.resolve().then(async () => {
    const errors: ClosingFailure[] = await own.closeAttempt?.().catch(classifyErrors) ?? [];
    family.open--;
    if (family.open === 0) {
      try {
        errors.push(...family.lostCleanups, ...await family.worker.close());
      } finally {
        await family.output.remove();
        family.withdrawSecrets();
      }
    } else if (failedToOpen) {
      // The caller receives the opening error. The last close reports any cleanup failures.
      family.lostCleanups.push(...errors);
      return;
    }
    throwClosingErrors(errors, 'disposing of the context');
  });
  return own.closing;
}

/** Opens the context's session and builds the members its engine supplies. */
async function openSession(family: Family, own: ContextLifetime, options: Opening): Promise<Context> {
  const { config, target } = family.worker.engine;
  const { storage, api, signal = NEVER_ABORTS } = options;
  const close = (): Promise<void> => closeContext(family, own);
  // Preparation can take long enough for a Blob to expire. Check again here and once more as it restores.
  const restored = storage === undefined ? undefined : restoredStorage(api, storage, target);
  const failures = new FailureWatch();
  const cache = createAgentCacheContext({
    cache: config.cache,
    projectRoot: config.projectRoot,
    projectId: '@e2e-dev/core',
    testId: `core:${options.name ?? 'default'}`,
    target: targetIdentity(target),
    attemptIndex: 0,
    recordings: family.recordings,
  });
  // An engine's open or storage restore can fail with a cause holding a cookie or a proxy password; none of it leaves core.
  const opened = await redactOpening(() => openClientSession(family.worker.engine, {
    signal,
    identity: (attemptId) => ({ testId: `core:${attemptId}`, segments: ['core', `host-${family.hostId}-${attemptId}`] }),
    onWorkerDirty: () => { family.retired = true; },
    onLaunchCleanupFailure: (errors) => family.lostCleanups.push(...errors),
    onProgress: failures.onProgress,
    cancelsOnClose: {
      closed: () => new E2EError('infrastructure', 'CANCELLED', 'the context is disposed of'),
      cut: (call) => new E2EError('infrastructure', 'CANCELLED', `the context was disposed of while ${call} was running`),
    },
    // No report stands between an operation's error and the program, so the error itself is classified and redacted.
    redactThrown: true,
    retainSteps: RETAINED_STEPS,
    ...(restored === undefined ? {} : { state: restored }),
    cache,
    // A model failure a program caught belongs to that call alone.
    models: new WorkerModels(),
  }));
  own.closeAttempt = async () => {
    // Cancellation cuts running calls immediately. Only steps verified before close can confirm recordings.
    const settlement = opened.budget.signal.aborted ? undefined : failures.settlement(opened.steps);
    opened.cancel();
    const errors: ClosingFailure[] = [];
    if (cache !== undefined) {
      try {
        await waitAtMost(settleStagedTraces(cache, settlement), config.cleanupTimeout);
      } catch (cause) {
        errors.push(serializeError(classifyError(cause), { phase: 'cleanup', redact: processSecrets.redact }));
      }
    }
    errors.push(...await opened.close());
    return errors;
  };
  failures.watch(opened.steps);
  const { parts, agentRuntime } = createClientRuntime(opened.environment);
  if (family.timeout !== undefined) {
    agentRuntime.engine.setDefaultTimeouts({ action: family.timeout, assertion: family.timeout, lifecycle: family.timeout });
  }
  // Redact extension failures while the session is open and its secrets are still known.
  const context = await redactOpening(async () => createLaunchedContext(parts(), {
    agent: lazily(() => createAgentFixture(agentRuntime)),
    create: (createOptions) => {
      if (own.closing !== undefined) return Promise.reject(disposedOf());
      if (signal.aborted) return Promise.reject(new E2EError('infrastructure', 'CANCELLED', 'the context is cancelled: its signal aborted'));
      return createSibling(family, createOptions);
    },
    close,
    dispose: close,
  }));
  // The attempt also follows the launch signal, which may have aborted while building engine members.
  if (opened.signal.aborted) {
    throw new E2EError('infrastructure', 'CANCELLED', 'the context was cancelled while it was opening');
  }
  return Object.freeze(context);
}

/** What every call on a context closed fails with, as the docs promise for each operation after `close()`. */
function disposedOf(): E2EError {
  return new E2EError('infrastructure', 'CANCELLED', 'the context is closed');
}
