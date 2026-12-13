/**
 * The Electron engine for e2e: an Electron app's body built with the public
 * `defineEngine`, validated by the same rules and graded by the same
 * capabilities as any other engine. Core imports nothing from here, and this
 * package imports nothing from another engine and no automation library: the
 * contract comes from `@e2e-dev/core/engine`, and it speaks the DevTools
 * protocol itself. It adds its members to `context` and each screen's members the
 * way the browser engine adds its own.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import {
  ConfigurationError,
  defineEngine,
  EngineError,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  rejectUnknownKeys,
  type EngineAppDeclaration,
  type EngineHandle,
  type EngineSessionHandle,
  type EngineValidateOptions,
  type EngineValidateResult,
  type EngineWorker,
} from '@e2e-dev/core/engine';
import { electronExtension } from './electron.ts';
import { appPathProblem, describeExecutable, ensureElectronBinary, installedVersion, resolveExecutable } from './executable.ts';
import type { ElectronExtension } from './fixtures.ts';
import { checkCwd, checkLaunchArguments, electronApp, resolveOptions, type ElectronOptions, type ResolvedElectronOptions } from './options.ts';
import { ElectronSurface } from './surface.ts';

/**
 * The handle `electron()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface ElectronEngine extends EngineHandle<undefined, 'electron', ElectronExtension> {}

/**
 * Creates one Electron engine. A test launches the app with `app.open()`, on
 * an empty user-data directory of its context's own; `app.restart()`
 * relaunches it on the same data, `app.clearState()` on empty data, and every
 * context ends with its app quit. Each `context.create()` opens another app
 * process on a user-data directory of its own. Its windows are the screens
 * of a context, which the agent and a screen's `activate()` switch between:
 * `screen` stays on the first, whichever one is active.
 */
export function electron(options: ElectronOptions = {}): ElectronEngine {
  const resolved = resolveOptions(options);
  return defineEngine<undefined, 'electron', ElectronExtension>({
    name: 'electron',
    version: ownVersion(),
    platform: 'electron',
    validate: (app, validateOptions) => validate(app, validateOptions, resolved.executablePath),
    doctor({ app, projectRoot }) {
      const executable = describeExecutable(projectRoot, resolved.executablePath, process.env);
      const checks: { id: string; status: 'pass' | 'warn' | 'fail'; message: string }[] = [{ id: 'electron', status: executable.status, message: executable.message }];
      const { appPath } = electronApp(app.declared);
      const problem = appPath === undefined ? undefined : appPathProblem(projectRoot, appPath);
      if (problem !== undefined) checks.push({ id: 'electron-app', status: 'fail', message: problem });
      return Promise.resolve(checks);
    },
    async prepare({ projectRoot, signal, onEvent }) {
      await ensureElectronBinary(projectRoot, resolved.executablePath, process.env, (message) => onEvent({ type: 'notice', message }), signal);
      return {};
    },
    start: ({ app, projectRoot }) => Promise.resolve(startWorker(resolved, electronApp(app.declared), projectRoot)),
  });
}

/**
 * One worker: the binary resolved and the app checked once, so a wrong path
 * is one error rather than every test's launch failing. Every handle it opens
 * launches an app process of its own, on a user-data directory of its own.
 */
function startWorker(options: ResolvedElectronOptions, app: ReturnType<typeof electronApp>, projectRoot: string): EngineWorker<ElectronExtension> {
  const executable = resolveExecutable(projectRoot, options.executablePath, process.env);
  const problem = app.appPath === undefined ? undefined : appPathProblem(projectRoot, app.appPath);
  if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', problem);
  checkLaunchArguments(app.launchArguments);
  checkCwd('electron({ cwd })', projectRoot, options.cwd, 'INVALID_CONFIG');
  const installed = installedVersion(projectRoot, options.executablePath, process.env);
  const open = new Set<ElectronSurface>();
  // Set before the first teardown await, so an open that arrives while the worker ends launches nothing it would leave behind.
  let disposed = false;
  return {
    open({ traced, onEvent, signal }) {
      if (disposed) return Promise.reject(new EngineError('INVALID_STATE', 'this Electron worker is disposed, so it opens no more contexts', { retryable: false }));
      if (signal.aborted) return Promise.reject(new EngineError('CANCELLED', 'opening the Electron handle was cancelled', { retryable: false }));
      const surface = new ElectronSurface(options, {
        projectRoot,
        app,
        executable,
        env: process.env,
        ...(installed === undefined ? {} : { installed }),
        ...(traced === true ? { traced } : {}),
        ...(onEvent === undefined ? {} : { onEvent }),
        released: () => open.delete(surface),
      });
      open.add(surface);
      return Promise.resolve(electronHandle(surface));
    },
    async dispose(disposeOptions) {
      disposed = true;
      const surfaces = [...open];
      open.clear();
      await Promise.all(surfaces.map((surface) => surface.dispose(disposeOptions)));
    },
  };
}

/** What `perform` honors: every locator action and the input-only kinds, taps with modifiers. */
const ACTIONS = { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'multiTap', 'setInputFilePayloads'], modifiers: true } as const;

/**
 * The handle over one surface: a plain object of its operations, so core
 * reads its capabilities off what it declares and nothing else.
 */
export function electronHandle(surface: ElectronSurface): EngineSessionHandle<ElectronExtension> {
  return {
    observe: (observeOptions, call) => surface.observe(observeOptions, call),
    locate: (expression, call) => surface.locate(expression, call),
    perform: (ref, action, call) => surface.perform(ref, action, call),
    actions: ACTIONS,
    performAt: (point, action, call) => surface.performAt(point, action, call),
    pointerActions: { kinds: POINTER_ACTION_KINDS },
    measureViewportIntersection: (ref, call) => surface.measureViewportIntersection(ref, call),
    info: () => Promise.resolve(surface.info()),
    // No `navigate`: an Electron app loads its own pages, so the runner serves `app.open()` with `restart`, a fresh launch.
    back: (call) => surface.back(call),
    restart: (call) => surface.restart(call),
    reset: (call) => surface.reset(call),
    flush: (call) => surface.flush(call),
    keyboard: {
      type: ({ text, replace }, call) => surface.typeText(text, { replace: replace === true }, call),
      press: ({ key, modifiers }, call) => surface.pressKey(modifiers === undefined || modifiers.length === 0 ? key : [...modifiers, key].join('+'), call),
    },
    // No `open`: only the app opens a window.
    screens: {
      list: (call) => surface.screens(call),
      focus: async ({ id }, call) => surface.activateWindow(surface.screenWindow(id), call),
      close: async ({ id }, call) => surface.closeWindow(surface.screenWindow(id), call),
    },
    artifacts: {
      // Chromium paints the whole page past the viewport, and the masks with it.
      screenshot: (screenshotOptions, call) => surface.screenshot(screenshotOptions, call),
      startVideo: (call) => surface.startVideo(call),
      stopVideo: () => surface.stopVideo(),
    },
    extend: (step, screen) => electronExtension(surface, step, screen),
    dispose: (disposeOptions) => surface.dispose(disposeOptions),
  };
}

/** The fields of a target's `app` an Electron target takes: its own, and the core ones it has a use for. */
const APP_KEYS = ['appPath', 'launchArguments', 'identity', 'environment'];

/** Core fields of a target's `app` an Electron app has no use for, and what to do instead. */
const REFUSED_APP_KEYS: Readonly<Record<string, string>> = {
  url: 'declares app.url, but an electron() target launches an app that loads its own pages; name the app with app.appPath, its directory or main script',
  basicAuth: 'declares app.basicAuth, but an electron() target has no URL to send it to',
  linkBase: 'declares app.linkBase, but an electron() target opens no links; the app loads its own pages',
  bundleId: 'declares app.bundleId, which an electron() target cannot launch; name the app with app.appPath',
  permissions: 'declares app.permissions, which an electron() target cannot set',
};

/**
 * An Electron target names the app the Electron binary runs, `app.appPath`
 * (its directory or main script), unless `executablePath` names a packaged
 * app that knows its own. It has no URL: the app loads its own pages. The
 * app's identity, which binds saved sessions and keys the cache, is the
 * declared `appPath`; a packaged app gets none, so declare `app.identity`
 * to tell two packaged apps of one target apart.
 */
function validate(app: EngineAppDeclaration, { fileApp }: EngineValidateOptions, executablePath: string | undefined): EngineValidateResult {
  if (fileApp === true) throw new ConfigurationError('INVALID_CONFIG', REFUSED_APP_KEYS['url']!);
  const refused = Object.keys(REFUSED_APP_KEYS).find((key) => app[key] !== undefined);
  if (refused !== undefined) throw new ConfigurationError('INVALID_CONFIG', REFUSED_APP_KEYS[refused]!);
  rejectUnknownKeys('app', app, APP_KEYS);
  const { appPath } = app;
  if (appPath !== undefined && (typeof appPath !== 'string' || appPath.trim() === '')) throw new ConfigurationError('INVALID_CONFIG', 'app.appPath must be a path, the app\'s directory or main script');
  const launchArguments = app['launchArguments'];
  if (launchArguments !== undefined && !isArgumentList(launchArguments)) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.launchArguments must be a list of strings on an electron() target');
  }
  const nul = launchArguments?.findIndex((argument) => argument.includes('\u0000')) ?? -1;
  if (nul !== -1) throw new ConfigurationError('INVALID_CONFIG', `app.launchArguments item ${nul} holds a NUL character`);
  checkLaunchArguments(launchArguments);
  if (appPath === undefined && executablePath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "needs app.appPath, the Electron app's directory or main script, such as app: { appPath: '.' }; or name a packaged app with electron({ executablePath })",
    );
  }
  // The declared path, relative and with `/`, names the same app on every machine and OS. A
  // packaged app's executablePath is this machine's install location, so it names none.
  return appPath === undefined ? {} : { appIdentity: path.posix.normalize(appPath.split(path.sep).join('/')) };
}

/** Launch arguments as a list, the one form Electron's command line takes. */
function isArgumentList(launchArguments: unknown): launchArguments is readonly string[] {
  return Array.isArray(launchArguments) && launchArguments.findIndex((argument) => typeof argument !== 'string') === -1;
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
