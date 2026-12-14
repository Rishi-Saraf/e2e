/**
 * The experimental WebDriver BiDi engine for e2e: a browser driven through
 * the W3C WebDriver BiDi protocol, built with the public `defineEngine`,
 * validated by the same rules and graded by the same capabilities as any
 * other engine. Firefox speaks BiDi itself; Chromium speaks it through the
 * chromium-bidi mapper, which this package runs in a child process over
 * the browser's DevTools endpoint. Core imports nothing from here, and this
 * package imports nothing from another engine and no automation library.
 * It adds browser members on `context`, a subset of `@e2e-dev/web`'s with the
 * same names, and `locator` and `frameLocator` on each screen.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import {
  ConfigurationError,
  defineEngine,
  rejectUnknownKeys,
  type Engine,
  type EngineAppDeclaration,
  type EngineDoctorCheck,
  type EngineDoctorOptions,
  type EngineValidateOptions,
} from '@e2e-dev/core/engine';
import type { BidiExtension } from './fixtures.ts';
import { ConfiguredInitScripts } from './init-scripts.ts';
import { describeBrowser, ensureBrowser } from './install/index.ts';
import { isExecutableFile } from './launch/executable.ts';
import { registerEngineOptions } from './live-surface.ts';
import { resolveOptions, type BidiOptions, type ResolvedBidiOptions } from './options.ts';
import { validatePermissions } from './permissions.ts';
import { BidiWorker } from './worker.ts';

/**
 * The handle `bidi()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface BidiEngine extends Engine<undefined, 'web', BidiExtension> {}

/** App fields that describe an installed native app, which a browser target cannot open. */
const NATIVE_APP_KEYS = ['bundleId', 'appPath', 'launchArguments'] as const;

/** Every field a bidi target's app takes; `command` and `readyUrl` are core's and never reach `validate`. */
const APP_KEYS = ['url', 'basicAuth', 'identity', 'environment', 'permissions', 'command', 'readyUrl'];

/**
 * Creates one WebDriver BiDi engine: one browser per worker, launched from a
 * pinned build the engine downloads (or `executablePath`), and one user
 * context per handle, so every context starts with no cookies, storage, or
 * tabs of another and runs beside the others on the same browser.
 */
export function bidi(options: BidiOptions = {}): BidiEngine {
  const resolved = resolveOptions(options);
  const handle = defineEngine<undefined, 'web', BidiExtension>({
    name: 'bidi',
    version: ownVersion(),
    platform: 'web',
    validate: (app, validateOptions) => validate(app, validateOptions, resolved),
    doctor: (doctorOptions) => doctor(resolved, doctorOptions),
    async prepare({ headed, signal, onEvent }) {
      // The pinned build the run takes (Chromium's headless shell unless it is headed), unless `executablePath` names one.
      if (resolved.executablePath === undefined) await ensureBrowser(resolved.browser, headed, { env: process.env, log: (message) => onEvent({ type: 'notice', message }), signal });
      return {};
    },
    start: (startOptions) => BidiWorker.start(resolved, startOptions),
  });
  registerEngineOptions(handle, resolved);
  return handle;
}

/** A bidi target opens its app at `app.url`, over http(s): it has no installed app and reads no local file yet. */
function validate(app: EngineAppDeclaration, { fileApp }: EngineValidateOptions, options: ResolvedBidiOptions): void {
  for (const key of NATIVE_APP_KEYS) {
    if (app[key] !== undefined) throw new ConfigurationError('INVALID_CONFIG', `declares app.${key}, which describes an installed device app; a bidi() target opens app.url`);
  }
  if (app['linkBase'] !== undefined) throw new ConfigurationError('INVALID_CONFIG', 'declares app.linkBase, which opens links on a device; a bidi() target opens paths against app.url');
  rejectUnknownKeys('app', app, APP_KEYS);
  if (app.url === undefined) throw new ConfigurationError('INVALID_CONFIG', "needs app.url: bidi() opens the app at a URL, such as app: { url: 'http://localhost:3000' }");
  if (fileApp === true) {
    if (options.headers !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', "opens a file app.url, and bidi({ headers }) always goes to the app's origin, which a file does not have");
    }
    if (app.basicAuth !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', "opens a file app.url, and app.basicAuth requires an http(s) origin");
    }
    throw new ConfigurationError('INVALID_CONFIG', 'names a file for app.url, which a bidi() target cannot open yet: serve it over http(s)');
  }
  if (options.credentialOrigins !== undefined && options.headers === undefined && app.basicAuth === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', "bidi({ credentialOrigins }) requires bidi({ headers }) or the app's basicAuth: it lists more origins that receive them");
  }
  validatePermissions(options.browser, app['permissions']);
}

/** For `e2e doctor`: whether a run has a browser to start and readable init scripts. */
async function doctor(options: ResolvedBidiOptions, { projectRoot, headed }: EngineDoctorOptions): Promise<readonly EngineDoctorCheck[]> {
  const initChecks = await new ConfiguredInitScripts(options.initScripts).doctor(projectRoot);
  if (options.executablePath !== undefined) {
    const executable = path.resolve(projectRoot, options.executablePath);
    if (!isExecutableFile(executable)) return [{ id: 'browser', status: 'fail', message: `bidi({ executablePath }) names ${executable}, which is not an executable file` }, ...initChecks];
    return [{ id: 'browser', status: 'pass', message: `${options.browser} at ${executable}` }, ...initChecks];
  }
  const found = describeBrowser(options.browser, headed, process.env);
  return [{ id: 'browser', status: found.status, message: found.message }, ...initChecks];
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
