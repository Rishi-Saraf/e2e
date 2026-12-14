/**
 * The app of one session: its lifecycle (`open`, `close`, storage,
 * screenshots, recordings) as steps, and the `app` object a context and the
 * test's `app` fixture hold.
 */

import path from 'node:path';
import { addMembers } from './context.ts';
import { classifyError, ConfigurationError, E2EError, errorMessage, InfrastructureError, isE2EError, TestError } from '../internal/errors.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { stepTimeout } from '../internal/time.ts';
import { navigationLabel, printableUrl } from '../internal/urls.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import { launchesPinnedApp } from '../config/targets.ts';
import type { ResolvedTarget } from '../config/resolve.ts';
import type { ActionOptions, App, AppScreenshotOptions, CommandConfig, RecordedVideo, RecordingOptions } from '../types.ts';
import { captureAppScreenshot, describeAppScreenshot, parseAppScreenshotCall } from './app-screenshot.ts';
import type { AttemptEnvironment } from './fixtures.ts';
import { sessionRecordings } from './recordings.ts';
import { adoptSecrets, sessionLedger } from './secrecy.ts';
import { rememberStorage, restorableStorage } from './storage-blob.ts';

/** Lifecycle, screen actions and storage for one session. */
export interface AppLifecycle extends App {
  /** Opens the configured URL or pinned app before the first observation. */
  openInitial(): Promise<void>;
  /** Opens `url` as written on the first screen, as the engine's `navigate` resolves it. */
  navigate(url: string, options?: ActionOptions): Promise<void>;
  /** Closes the app when it runs and clears persisted storage; the app stays closed. */
  clear(): Promise<void>;
  back(options?: ActionOptions): Promise<void>;
  screenshot(labelOrOptions?: string | AppScreenshotOptions, options?: AppScreenshotOptions): Promise<string>;
  startRecording(options?: RecordingOptions): Promise<void>;
  stopRecording(): Promise<readonly [RecordedVideo, ...RecordedVideo[]]>;
  /** Reads the persisted storage as one opaque blob. */
  readStorage(): Promise<Blob>;
  /** Closes the app when it runs and replaces the persisted storage with a blob `readStorage` read; the app stays closed. */
  writeStorage(storage: unknown): Promise<void>;
}

/**
 * Network-level failures a browser or device reports when nothing is
 * listening where the app should be. Anything else that fails a navigation
 * (a certificate, a 500, a crash mid-load) stays an engine failure.
 */
const NOTHING_LISTENING =
  /ERR_CONNECTION_REFUSED|ECONNREFUSED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|ERR_ADDRESS_UNREACHABLE|EHOSTUNREACH|ERR_CONNECTION_TIMED_OUT|ETIMEDOUT/;

/**
 * Adds a recovery hint to navigation connection errors using the target's
 * command configuration. A `reuseExisting` command may have attached to a
 * process the runner did not start, whose output `app.command.log` never
 * holds, so its hint does not promise that output.
 */
function unreachableApp(cause: unknown, url: string, command: CommandConfig | undefined): InfrastructureError | undefined {
  if (isE2EError(cause)) return undefined;
  const match = NOTHING_LISTENING.exec(errorMessage(cause));
  if (match === null) return undefined;
  const hint =
    command === undefined
      ? "start the app there, point the target's app.url at where it runs, or give the target an app.command so the runner starts it"
      : command.reuseExisting === true
        ? "check that the process serving the target's app.url still runs. With reuseExisting the runner may use a process it did not start, and app.command.log captures only a command the runner started"
        : "check the target's app.command output and app.url. Set app.command.log if output is not captured";
  return new InfrastructureError(
    'APP_UNREACHABLE',
    `nothing answered at ${url} (${match[0]}); ${hint}`,
    // Driver errors and nested causes can echo the original URL.
    { cause: new Error(match[0]) },
  );
}

/** Preserve the error category without carrying a credential-bearing driver log, stack or nested cause into the report. */
function failedOpen(target: Pick<ResolvedTarget, 'app'>, url: string, cause: unknown): unknown {
  const { base } = target.app;
  const resolved = URL.parse(url, base?.href);
  if (resolved !== null && ['http:', 'https:'].includes(resolved.protocol)) {
    const unreachable = unreachableApp(cause, printableUrl(resolved.href), target.app.command);
    if (unreachable !== undefined) return unreachable;
  }
  const label = navigationLabel(url, base?.href);
  if (label === url) return cause;
  const { category, code, retryable } = classifyError(cause);
  return new E2EError(category, code, label === '' ? 'navigation failed' : `navigation to ${label} failed`, { retryable });
}

/** What the app lifecycle of a session is built from. */
export type LifecycleEnvironment = Pick<AttemptEnvironment, 'config' | 'steps' | 'target' | 'session' | 'artifacts'>;

/** Builds the app lifecycle of `environment`'s session over the screen `engine` names. */
export function appLifecycle(environment: LifecycleEnvironment, engine: LocatorEngine): AppLifecycle {
  const { config, steps, target } = environment;
  const recordings = sessionRecordings(environment.session, target.name);
  /** The session recorder follows the active screen even when called on a background tab. */
  const recordingOperation = () => {
    const { screenId: _screen, ...operation } = engine.operation();
    return operation;
  };
  /** What bounds an open or a close: the default a program set, else the test's timeout. */
  const lifecycleMs = (): number => engine.lifecycleTimeout ?? config.timeout;

  /** The engine's storage capability, or a refusal naming the requested operation. */
  const storage = (operation: 'get' | 'set') => {
    const { captureState, restoreState } = engine.session;
    if (captureState === undefined || restoreState === undefined) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `context.storage.${operation}() cannot run on target "${target.name}": engine ${target.engine.name} has no storage capability`);
    }
    return { capture: captureState, restore: restoreState };
  };

  return {
    async openInitial() {
      const { base } = target.app;
      if (base === undefined) {
        if (launchesPinnedApp(target, engine.session)) await this.open();
      } else if (engine.session.app.hasOpen) {
        await this.open();
      } else if (engine.session.verbs.has('navigate')) {
        await this.navigate(base.href);
      } else {
        throw new ConfigurationError(
          'UNSUPPORTED_CAPABILITY',
          `target "${target.name}" sets app.url, but engine ${target.engine.name} can neither open the app nor navigate to ${base.href}`,
        );
      }
    },
    async open(options) {
      if (typeof options === 'string') {
        const hint = engine.session.verbs.has('navigate') ? ': open one with screen.navigate(path)' : '';
        throw new TestError('INVALID_ARGUMENT', `app.open() takes an options object, not a path${hint}`);
      }
      if (options !== undefined && !isPlainObject(options)) throw new TestError('INVALID_ARGUMENT', 'app.open() takes an options object');
      if (options?.restart !== undefined && typeof options.restart !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'app.open() option restart must be a boolean');
      const { timeout: requested, ...given } = options ?? {};
      const timeout = stepTimeout(requested, 'app.open') ?? lifecycleMs();
      await steps.run('app', 'app.open', options?.restart === true ? '{ restart: true }' : '', async () => {
        try {
          await engine.session.app.open(engine.operation(timeout), options === undefined ? undefined : given);
        } catch (cause) {
          throw target.app.base === undefined ? cause : failedOpen(target, target.app.base.href, cause);
        }
      });
    },
    async close(options) {
      rejectUnknownOptions('app.close', options, ['timeout']);
      const timeout = stepTimeout(options?.timeout, 'app.close') ?? lifecycleMs();
      await steps.run('app', 'app.close', '', () => engine.session.app.close(engine.operation(timeout)));
    },
    navigate: (url, options) => {
      const api = 'screen.navigate';
      return steps.run('app', api, navigationLabel(url, target.app.base?.href), async () => {
        if (typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', `${api} takes the URL to open, as a string`);
        rejectUnknownOptions(api, options, ['timeout']);
        if (!engine.session.verbs.has('navigate')) {
          throw new ConfigurationError(
            'UNSUPPORTED_CAPABILITY',
            `${api}() cannot run on target "${target.name}": engine ${target.engine.name} opens no URL or link, it launches the app and takes no path`,
          );
        }
        try {
          await engine.session.app.navigate(url, engine.operation(stepTimeout(options?.timeout, api) ?? engine.navigationTimeout ?? lifecycleMs()));
        } catch (cause) {
          throw failedOpen(target, url, cause);
        }
      });
    },
    // Like restore, reset owns the close so a refused operation leaves the running app alone.
    clear: () => steps.run('app', 'context.storage.clear', '', () => engine.session.app.reset(engine.operation(lifecycleMs()))),
    back: (options) => steps.run('app', 'screen.back', '', async () => {
      const api = 'screen.back';
      rejectUnknownOptions(api, options, ['timeout']);
      if (!engine.session.verbs.has('back')) {
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}() is unavailable on target "${target.name}"`);
      }
      await engine.session.app.back(engine.operation(stepTimeout(options?.timeout, api) ?? engine.actionTimeout));
    }),
    screenshot: async (labelOrOptions, options) => {
      const call = parseAppScreenshotCall(labelOrOptions, options);
      return steps.run('app', 'screen.screenshot', describeAppScreenshot(call), async () => {
        const relative = await captureAppScreenshot(engine, environment.artifacts.dir, call);
        environment.steps.attachArtifact(environment.artifacts.register('screenshot', relative));
        return path.join(environment.artifacts.dir, relative);
      });
    },
    startRecording: (options) => {
      const name = options?.name;
      return steps.run('app', 'screen.startRecording', typeof name === 'string' ? name : '', async () => {
        await recordings.startSpan(name, recordingOperation());
      });
    },
    stopRecording: () =>
      steps.run('app', 'screen.stopRecording', '', async () => {
        const { ids, videos } = await recordings.stopSpan(recordingOperation(), environment.artifacts);
        for (const id of ids) environment.steps.attachArtifact(id);
        // Save the recording before surfacing a pending engine error.
        engine.session.throwPending();
        return videos;
      }),
    readStorage: () =>
      steps.run('app', 'context.storage.get', '', async () => {
        const { capture } = storage('get');
        const { data, expiresAt } = await capture(engine.operation(lifecycleMs()));
        rememberStorage(data, sessionLedger(environment.session, config.allSecrets), target, expiresAt);
        return data;
      }),
    writeStorage: (data) =>
      steps.run('app', 'context.storage.set', '', async () => {
        const api = 'context.storage.set';
        if (!(data instanceof Blob)) throw new TestError('INVALID_ARGUMENT', `${api}() takes the Blob storage.get() returned`);
        const secrets = restorableStorage(`${api}()`, data, target);
        const { restore } = storage('set');
        // The engine replaces the live app only after it accepts the storage. A failed web restore keeps its tabs.
        // Adopt secrets first since the restored app can echo a value this context never configured.
        adoptSecrets(sessionLedger(environment.session, config.allSecrets), secrets);
        await restore({ data }, engine.operation(lifecycleMs()));
      }),
  };
}

/** The lifecycle behind each app fixture, including the handle's opening capabilities. */
const lifecycles = new WeakMap<object, AppLifecycle>();

/** Opens the exploration target when its handle can launch the app or navigate to its URL. */
export async function openInitialApp(app: App): Promise<void> {
  await lifecycles.get(app)?.openInitial();
}

/** Bind the handle's lifecycle and copy the engine's additional app members. */
export function createApp(lifecycle: AppLifecycle, members: object | undefined): App {
  const app: App = { open: lifecycle.open, close: lifecycle.close };
  if (members !== undefined) addMembers(app, members, 'app');
  lifecycles.set(app, lifecycle);
  return app;
}
