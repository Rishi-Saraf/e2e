/**
 * `launch` from `@e2e-dev/core`: drive a browser or a device from plain code,
 * with no test runner, config file, or report. Each call owns one worker
 * and one isolated client. Closing the client releases both.
 */

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { createAgentCacheContext, settleStagedTraces } from '../cache/context.ts';
import { storedRecordingsFor } from '../cache/rekeyed.ts';
import { checkPlainTools } from '../config/agent.ts';
import { envName } from '../config/secrets.ts';
import { resolveConfig, type ResolvedConfig } from '../config/resolve.ts';
import { isEngineHandle } from '../engine/manifest.ts';
import type { SessionEvent } from '../engine/session.ts';
import { tell } from '../engine/session-routes.ts';
import { classifyErrors, classifyError, serializeError, ConfigurationError, E2EError, TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { NEVER_ABORTS, waitAtMost } from '../internal/time.ts';
import { createAgentFixture } from '../agent/index.ts';
import { createLaunchedContext } from '../run/context.ts';
import { createClientRuntime } from '../run/fixtures.ts';
import { lazily } from '../run/screen-lifecycle.ts';
import { openClientSession } from '../run/client-session.ts';
import { checkContextName, checkSignal, checkStorage } from '../run/context-options.ts';
import { createOutput, throwClosingErrors, type ClosingFailure } from '../run/launch-resources.ts';
import { redactOpening } from '../run/redact-opening.ts';
import { processSecrets, registerProviderKeys, shareLaunchSecrets } from '../run/secrecy.ts';
import { targetIdentity } from '../run/sessions.ts';
import { restoredStorage } from '../run/storage-blob.ts';
import { openWorker, type WorkerScope } from '../run/worker-scope.ts';
import { WorkerModels } from '../run/worker-models.ts';
import type { AppConfig, CacheConfig, CacheMode, SecretsConfig } from '../types.ts';
import type { AgentsConfig } from '../types/agent-config.ts';
import type { Context, LaunchEngine } from '../types/context.ts';
import { FailureWatch } from './internals.ts';

export interface LaunchOptions {
  /** A stable name separates agent replay recordings by flow. */
  readonly name?: string | undefined;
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
  /** Storage `context.storage.get()` read on a context of the same engine and app, restored into this context. */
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
  /** Cancels opening and operations on this context. Close it even after aborting. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Where screenshots, downloads, and recordings are written, from `cwd`.
   * Default: a fresh directory under the system temp directory, deleted
   * when this context closes.
   */
  readonly artifactsDir?: string | undefined;
  /** The directory upload paths and relative files resolve against, `artifactsDir` and the cache directory included; default `process.cwd()`. */
  readonly cwd?: string | undefined;
  /**
   * What happened outside operations on this context:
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

const LAUNCH_OPTION_KEYS = ['name', 'app', 'secrets', 'storage', 'agents', 'cache', 'headed', 'timeout', 'signal', 'artifactsDir', 'cwd', 'onEvent'] as const;
/** The finished steps a context keeps, what its agent reads as the steps before its own; a bot's context runs for days. */
const RETAINED_STEPS = 500;

/**
 * Opens one independent client, even when the same engine is used twice.
 * Close it with `await using` or `close()`. In a test, use the launch
 * fixture for automatic cleanup and reporting.
 */
export function launch<Engine extends LaunchEngine>(engine: Engine, options?: LaunchOptions): Promise<Context<Engine>>;
export async function launch(engine: LaunchEngine, options: LaunchOptions = {}): Promise<Context> {
  const checked = checkLaunch(engine, options);
  const output = await createOutput(checked.artifactsDir === undefined ? undefined : path.resolve(checked.projectRoot, checked.artifactsDir), 'e2e-core-');
  let worker: WorkerScope | undefined;
  const releases: (() => void)[] = [];
  const errors: ClosingFailure[] = [];
  let closeSession: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    // Publish before cancellation so a synchronous abort listener joins this close.
    closing ??= Promise.resolve().then(async () => {
      try {
        await closeSession?.().catch((cause: unknown) => errors.push(...classifyErrors(cause)));
        if (worker !== undefined) errors.push(...await worker.close());
      } finally {
        await output.remove();
        for (const release of releases) release();
      }
      throwClosingErrors(errors, 'disposing of the context');
    });
    return closing;
  };
  try {
    const config = await resolveLaunch(engine, options, checked, output.dir);
    releases.push(shareLaunchSecrets(config.allSecrets));
    const target = config.targets[0]!;
    const { name, storage, timeout } = checked;
    // Invalid storage must not download a browser or claim a device.
    const restored = storage === undefined ? undefined : await redactOpening(async () => restoredStorage('launch()', storage, target));
    const listener = options.onEvent;
    const onEvent = listener === undefined ? undefined : (event: SessionEvent) => tell(listener, event);
    const signal = options.signal ?? NEVER_ABORTS;
    const onLaunchCleanupFailure = (cleanup: readonly ClosingFailure[]): void => { errors.push(...cleanup); };
    worker = await redactOpening(() => openWorker({
      onLaunchCleanupFailure,
      config, target, env: process.env, headed: options.headed ?? false, signal, onEvent,
      ...(onEvent === undefined ? {} : { notice: (_target: string, message: string) => onEvent({ type: 'notice', message }) }),
    }));
    const { engine: executor } = worker;
    const failures = new FailureWatch();
    const cache = createAgentCacheContext({
      cache: config.cache,
      projectRoot: config.projectRoot,
      projectId: '@e2e-dev/core',
      testId: `core:${name ?? 'default'}`,
      target: targetIdentity(target),
      attemptIndex: 0,
      recordings: storedRecordingsFor(config.cache),
    });
    const opened = await redactOpening(() => {
      // Storage can expire during worker preparation.
      restored?.check?.();
      return openClientSession(executor, {
        signal,
        // Neither the platform nor the flow name belongs in an artifact path.
        identity: (id) => ({ testId: `core:${id}`, segments: ['core', `host-${randomBytes(12).toString('hex')}-${id}`] }),
        onLaunchCleanupFailure,
        holdSecrets: (release) => releases.push(release),
        onProgress: failures.onProgress,
        cancelsOnClose: {
          closed: () => new E2EError('infrastructure', 'CANCELLED', 'the context is disposed of'),
          cut: (call) => new E2EError('infrastructure', 'CANCELLED', `the context was disposed of while ${call} was running`),
        },
        redactThrown: true,
        retainSteps: RETAINED_STEPS,
        ...(restored === undefined ? {} : { state: restored }),
        cache,
        models: new WorkerModels(),
      });
    });
    closeSession = async () => {
      // Only checks completed before cancellation can confirm replay recordings.
      const settlement = opened.budget.signal.aborted ? undefined : failures.settlement(opened.steps);
      opened.cancel();
      if (cache !== undefined) {
        try {
          await waitAtMost(settleStagedTraces(cache, settlement), config.cleanupTimeout);
        } catch (cause) {
          errors.push(serializeError(classifyError(cause), { phase: 'cleanup', redact: processSecrets.redact }));
        }
      }
      errors.push(...await opened.close());
    };
    failures.watch(opened.steps);
    const { parts, agentRuntime } = createClientRuntime(opened.environment);
    if (timeout !== undefined) agentRuntime.engine.setDefaultTimeouts({ action: timeout, assertion: timeout, lifecycle: timeout });
    const context = await redactOpening(async () => createLaunchedContext(parts(), {
      agent: lazily(() => createAgentFixture(agentRuntime)), close, dispose: close,
    }));
    if (opened.signal.aborted) throw new E2EError('infrastructure', 'CANCELLED', 'the context was cancelled while it was opening');
    return Object.freeze(context);
  } catch (cause) {
    try {
      await close();
    } catch (cleanup) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new AggregateError([cause, ...classifyErrors(cleanup)], `launch() failed, and so did closing what it opened: ${message}`, { cause: cleanup });
    }
    throw cause;
  }
}

/** What `launch` reads off its arguments before it opens anything. */
interface CheckedLaunch {
  readonly name: string | undefined;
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
  const { name } = options;
  if (name !== undefined) checkContextName(name, 'launch()');
  if (options.app !== undefined) checkLaunchApp(options.app);
  checkSignal('launch', options.signal);
  // Before anything is prepared: an aborted launch downloads no browser and leases no device.
  if (options.signal?.aborted === true) throw new E2EError('infrastructure', 'CANCELLED', 'launch was cancelled before it started');
  const timeout = options.timeout;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0)) {
    throw new TestError('INVALID_ARGUMENT', 'launch timeout must be a positive integer number of milliseconds');
  }
  return {
    name, timeout,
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

/** Resolve a standalone target with the same config and secret validation as a test. */
function resolveLaunch(engine: LaunchEngine, options: LaunchOptions, checked: CheckedLaunch, output: string): Promise<ResolvedConfig> {
  return redactOpening(async () => {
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
    // Standalone output can live outside the project root.
    return { ...resolved, output };
  });
}
