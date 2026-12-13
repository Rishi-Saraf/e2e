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
import { resolveConfig, type ResolvedConfig, type ResolvedTarget } from '../config/resolve.ts';
import { isEngineHandle } from '../engine/manifest.ts';
import type { SessionEvent } from '../engine/session.ts';
import { tell } from '../engine/session-routes.ts';
import { classifyErrors, ConfigurationError, E2EError, InfrastructureError, TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { waitAtMost } from '../internal/time.ts';
import { isLaunchedContext } from '../run/context.ts';
import { checkContextName, checkSignal, checkStorage, contextState } from '../run/context-options.ts';
import { closeHost, closeSession, openWithOutput, throwClosingErrors, type HostOutput } from '../run/host-lifecycle.ts';
import { redactOpening } from '../run/redact-opening.ts';
import { registerProviderKeys, shareStaticSecrets } from '../run/secrecy.ts';
import { targetIdentity } from '../run/sessions.ts';
import { restoredStorage, restorableStorage } from '../run/storage-blob.ts';
import { openCoreHost, type StandaloneHost } from '../run/standalone.ts';
import type { StandaloneAttempt } from '../run/standalone-attempt.ts';
import { WorkerModels } from '../run/worker-models.ts';
import type { AppConfig, CacheConfig, CacheMode, SecretsConfig } from '../types.ts';
import type { AgentsConfig } from '../types/agent-config.ts';
import type { Context, LaunchEngine } from '../types/context.ts';
import { FailureWatch } from './internals.ts';

export interface LaunchOptions {
  /** The app: `url` on a browser; `bundleId` or `appPath` on a device, and `linkBase` for `app.open(path)` there. */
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
   * read, `app.open()` or `app.restart()`, and the engine's start. Without
   * it an action, a wait, or a read gets 30000, an app open or restart
   * 120000, and the engine's start 60000. An agent step has its own, `act`'s
   * `timeout`.
   */
  readonly timeout?: number | undefined;
  /** Cancels opening, and every context and operation. Disposing still releases what was opened. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Where screenshots, downloads, and recordings are written, from `cwd`.
   * Default: a fresh directory under the system temp directory, deleted
   * when the first context is disposed of.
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
 * starts its own scope. Even inside a test, the caller closes the context
 * with `await using` or `close()`. Its steps and videos stay out of the report.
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
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly host: StandaloneHost;
  readonly recordings: StoredRecordings | undefined;
  readonly timeout: number | undefined;
  /** The contexts open or opening, each with what ends it alone. */
  readonly open: Set<() => Promise<void>>;
  /** What closing a context that failed to open found: its opener met the opening's failure, so the first context's dispose reports these. */
  readonly lostCleanups: unknown[];
  /** Set once the first context's dispose started: no context opens after it. */
  closing: Promise<void> | undefined;
}

/** Opens the worker `launch` checked and its first context. */
async function launchFamily(engine: LaunchEngine, options: LaunchOptions, checked: CheckedLaunch): Promise<Context> {
  let opened: { readonly config: ResolvedConfig; readonly target: ResolvedTarget; readonly host: StandaloneHost };
  let output: HostOutput;
  /** Stops sharing the secrets with the contexts beside them; set once they are shared. */
  let withdrawSecrets = (): void => undefined;
  try {
    ({ opened, output } = await openWithOutput(checked.artifactsDir === undefined ? undefined : path.resolve(checked.projectRoot, checked.artifactsDir), 'e2e-core-', ({ dir }) => redactOpening(async () => {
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
      const config: ResolvedConfig = { ...resolved, output: dir };
      withdrawSecrets = shareStaticSecrets(config.allSecrets);
      const target = config.targets[0]!;
      // Checked before the engine prepares, and again as it restores: an expired or mismatched Blob downloads no browser and leases no device.
      if (checked.storage !== undefined) restorableStorage('launch()', checked.storage, target);
      const listener = options.onEvent;
      // Wrapped once here, where the program's listener enters: a throw or a rejection of an async one is the program's.
      const onEvent = listener === undefined ? undefined : (event: SessionEvent) => tell(listener, event);
      const host = await openCoreHost({
        config, target, env, headed: options.headed ?? false,
        // Workers name their targets alike, so their artifact folders are named after a token per worker instead.
        // Random, so workers in other processes, worker threads, or copies of this package differ too.
        hostId: randomBytes(12).toString('hex'),
        signal: anySignal(options.signal),
        onEvent,
        ...(onEvent === undefined ? {} : { notice: (_target: string, message: string) => onEvent({ type: 'notice', message }) }),
      });
      return { config, target, host };
    })));
  } catch (cause) {
    withdrawSecrets();
    throw cause;
  }
  const family: Family = { config: opened.config, target: opened.target, host: opened.host, recordings: storedRecordingsFor(opened.config.cache), timeout: checked.timeout, open: new Set(), lostCleanups: [], closing: undefined };
  const disposeAll = (): Promise<void> => published(family, () => (async () => {
      const errors = await closeHost({
        // Each context's dispose throws what it found, as a program meets it.
        session: async () => [
          ...(await Promise.all([...family.open].map((dispose) => dispose().then(() => [], classifyErrors)))).flat(),
          ...family.lostCleanups.splice(0).flatMap(classifyErrors),
        ],
        host: {
          close: async () => {
            try {
              return await family.host.close();
            } finally {
              withdrawSecrets();
            }
          },
        },
        output,
      });
      throwClosingErrors(errors, 'disposing of the context');
    })());
  try {
    return await openContext(family, { storage: checked.storage, signal: undefined, api: 'launch()', name: undefined }, disposeAll);
  } catch (cause) {
    try {
      await disposeAll();
    } catch (cleanup) {
      throw new AggregateError([cause, ...classifyErrors(cleanup)], `launch failed, and so did closing what it opened: ${errorMessage(cause)}`, { cause: cleanup });
    }
    throw cause;
  }
}

/**
 * Sets `family.closing` (or a context's own) to the close `start` begins,
 * and starts it a microtask later: a cancellation it signals can call
 * `close()` again synchronously, from an abort listener, and that call must
 * join this close instead of starting another.
 */
function published(holder: { closing: Promise<void> | undefined }, start: () => Promise<void>): Promise<void> {
  holder.closing ??= Promise.resolve().then(start);
  return holder.closing;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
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
    if (givenName !== undefined) checkContextName(givenName);
    name = givenName;
    ({ storage, signal } = contextState(options));
    if (storage !== undefined) restorableStorage('context.create()', storage, family.target);
  } catch (cause) {
    return Promise.reject(cause);
  }
  return openContext(family, { storage, signal, api: 'context.create()', name }, undefined);
}

/**
 * Opens one context of `family`. `disposeAll` is the first
 * context's: its dispose ends the whole family. A sibling's ends itself.
 */
async function openContext(
  family: Family,
  options: {
    readonly storage: Blob | undefined;
    readonly signal: AbortSignal | undefined;
    /** The call opening it, as a refused storage names it. */
    readonly api: string;
    readonly name: string | undefined;
  },
  disposeAll: (() => Promise<void>) | undefined,
): Promise<Context> {
  if (family.closing !== undefined) throw disposedOf();
  const { config, target } = family;
  const { storage, api } = options;
  // Checked again past the engine's preparation, which can take long enough for a Blob to expire, and once more as it restores.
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
  let attempt: StandaloneAttempt | undefined;
  const own: { closing: Promise<void> | undefined } = { closing: undefined };
  let failedToOpen = false;
  /** Aborts the opening when the context is disposed of before it is open. */
  const abandoned = new AbortController();
  const signal = anySignal(options.signal, abandoned.signal);
  let opening: Promise<StandaloneAttempt> | undefined;
  const closeOwn = (): Promise<void> => published(own, async () => {
    try {
      // Only an opening is cut here: an open context's calls are cancelled by its close, each by name.
      if (attempt === undefined) abandoned.abort(new E2EError('infrastructure', 'CANCELLED', 'the context was disposed of while it was opening'));
      // An opening still running is waited out, so what it opened is closed here and not left behind.
      const opened = attempt ?? await opening?.catch(() => undefined);
      if (opened === undefined) return;
      // Cancellation cuts running calls immediately. Only steps verified before close can confirm recordings.
      const settlement = opened.budget.signal.aborted ? undefined : failures.settlement(opened.steps);
      opened.cancel();
      const flush = cache === undefined ? [] : [() => waitAtMost(settleStagedTraces(cache, settlement), config.cleanupTimeout)];
      throwClosingErrors(await closeSession(opened, flush), 'disposing of the context');
    } catch (cause) {
      // The opener and the family may both await this close. Only the close itself records its failure.
      if (!failedToOpen) throw cause;
      family.lostCleanups.push(cause);
    } finally {
      // Counted among the family's contexts until it is closed: the first context's dispose awaits this same close before it ends the worker.
      family.open.delete(closeOwn);
    }
  });
  const dispose = disposeAll ?? closeOwn;
  /** Closes the context that failed to open; what that finds the first context's dispose reports, since the caller meets the opening's failure. */
  const closeLost = (): Promise<void> => {
    failedToOpen = true;
    return closeOwn();
  };
  // Counted among the family's contexts while it opens: the first context's dispose ends it too.
  family.open.add(closeOwn);
  // An engine's open or storage restore can fail with a cause holding a cookie or a proxy password; none of it leaves core.
  opening = redactOpening(() => family.host.openAttempt({
    signal,
    onProgress: failures.onProgress,
    cancelsOnClose: {
      closed: () => new E2EError('infrastructure', 'CANCELLED', 'the context is disposed of'),
      cut: (call) => new E2EError('infrastructure', 'CANCELLED', `the context was disposed of while ${call} was running`),
    },
    // No report stands between an operation's error and the program, so the error itself is classified and redacted.
    redactThrown: true,
    retainSteps: RETAINED_STEPS,
    ...(restored === undefined ? {} : { state: restored }),
    environment: () => ({
      ...(cache === undefined ? {} : { cache }),
      // Its own: a model failure a program caught is that call's, so it neither fails the close nor the other agents.
      models: new WorkerModels(),
      contextOwner: {
        kind: 'launched',
        create: (createOptions) => {
          // A context disposed of, or one of a family that is, opens no sibling: the worker is ending or the caller let it go.
          if (own.closing !== undefined || family.closing !== undefined) return Promise.reject(disposedOf());
          if (signal.aborted) return Promise.reject(new E2EError('infrastructure', 'CANCELLED', 'the context is cancelled: its signal aborted'));
          return createSibling(family, createOptions);
        },
        close: dispose,
        dispose,
      },
    }),
  }));
  try {
    attempt = await opening;
  } catch (cause) {
    family.open.delete(closeOwn);
    throw cause;
  }
  if (own.closing !== undefined) {
    await own.closing.catch(() => undefined);
    throw new E2EError('infrastructure', 'CANCELLED', 'the context was disposed of while it was opening');
  }
  failures.watch(attempt.steps);
  const opened = attempt;
  if (family.timeout !== undefined) {
    opened.agentRuntime.engine.setDefaultTimeouts({ action: family.timeout, assertion: family.timeout, lifecycle: family.timeout });
  }
  let context: Context;
  try {
    // The engine's `context` members are built now: a failure there ends the context it would have opened.
    // Redacted while the session is open, so its secrets are still known; an engine's `extend` can quote one.
    context = await redactOpening(async () => {
      opened.engineMembers();
      const built = opened.fixtures.context;
      if (!isLaunchedContext(built)) throw new InfrastructureError('WORKER_PROTOCOL', 'the context fixture of a launch() attempt is not a launched context');
      return built;
    });
  } catch (cause) {
    await closeLost();
    throw cause;
  }
  // The engine's members can take a while to build; a dispose of this context or of the family, or a signal, meanwhile closes it.
  // The attempt's signal, not the local one: it also follows the worker's, which `launch({ signal })` aborts.
  if (own.closing !== undefined || family.closing !== undefined || opened.signal.aborted) {
    await closeLost();
    throw new E2EError('infrastructure', 'CANCELLED', 'the context was disposed of or cancelled while it was opening');
  }
  Object.freeze(context);
  return context;
}

/** What every call on a context closed fails with, as the docs promise for each operation after `close()`. */
function disposedOf(): E2EError {
  return new E2EError('infrastructure', 'CANCELLED', 'the context is closed');
}

/** A signal that aborts when any of the given ones does; one that never aborts when none is given. */
function anySignal(...signals: readonly (AbortSignal | undefined)[]): AbortSignal {
  const given = signals.filter((signal) => signal !== undefined);
  return given.length === 1 ? given[0]! : AbortSignal.any(given);
}
