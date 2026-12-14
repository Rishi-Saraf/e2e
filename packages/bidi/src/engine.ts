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
  prepareLeases,
  rejectUnknownKeys,
  type BrowserWorkerData,
  type Engine,
  type EngineAppDeclaration,
  type EngineDoctorCheck,
  type EngineDoctorOptions,
  type EngineValidateOptions,
} from '@e2e-dev/core/engine';
import type { BidiExtension } from './fixtures.ts';
import { describeBrowser, ensureBrowser } from './install/index.ts';
import { isExecutableFile } from './launch/executable.ts';
import { resolveOptions, type BidiOptions, type ResolvedBidiOptions } from './options.ts';
import { BidiWorker } from './worker.ts';

/**
 * The handle `bidi()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface BidiEngine extends Engine<BrowserWorkerData, 'web', BidiExtension> {}

/** App fields that describe an installed native app, which a browser target cannot open. */
const NATIVE_APP_KEYS = ['bundleId', 'appPath', 'launchArguments'] as const;

/** Every field a bidi target's app takes; `command` and `readyUrl` are core's and never reach `validate`. */
const APP_KEYS = ['url', 'basicAuth', 'identity', 'environment', 'command', 'readyUrl'];

/**
 * Creates one WebDriver BiDi engine: one browser per worker, launched from a
 * pinned build the engine downloads (or `executablePath`), and one user
 * context per handle, so every context starts with no cookies, storage, or
 * tabs of another and runs beside the others on the same browser.
 * Experimental: its `context` members cover navigation, reads, `evaluate`, the
 * keyboard and mouse, cookies, the viewport, dialogs, and tabs; routes, the
 * clock, downloads, and video are not implemented yet.
 */
export function bidi(options: BidiOptions = {}): BidiEngine {
  const resolved = resolveOptions(options);
  return defineEngine<BrowserWorkerData, 'web', BidiExtension>({
    name: 'bidi',
    version: ownVersion(),
    platform: 'web',
    validate: (app, validateOptions) => validate(app, validateOptions),
    doctor: (doctorOptions) => doctor(resolved, doctorOptions),
    async prepare(prepareOptions) {
      if (resolved.provider !== undefined) return prepareLeases(resolved.provider, prepareOptions);
      if (resolved.connect !== undefined) return {};
      // The pinned build the run takes (Chromium's headless shell unless it is headed), unless `executablePath` names one.
      if (resolved.executablePath === undefined) {
        await ensureBrowser(resolved.browser, prepareOptions.headed, {
          env: process.env,
          log: (message) => prepareOptions.onEvent({ type: 'notice', message }),
          signal: prepareOptions.signal,
        });
      }
      return {};
    },
    start: (startOptions) => BidiWorker.start(resolved, startOptions),
  });
}

/** A bidi target opens its app at `app.url`, over http(s): it has no installed app, sets no permissions, and reads no local file yet. */
function validate(app: EngineAppDeclaration, { fileApp }: EngineValidateOptions): void {
  for (const key of NATIVE_APP_KEYS) {
    if (app[key] !== undefined) throw new ConfigurationError('INVALID_CONFIG', `declares app.${key}, which describes an installed device app; a bidi() target opens app.url`);
  }
  if (app['permissions'] !== undefined) throw new ConfigurationError('INVALID_CONFIG', 'declares app.permissions, which a bidi() target cannot set yet');
  if (app['linkBase'] !== undefined) throw new ConfigurationError('INVALID_CONFIG', 'declares app.linkBase, which opens links on a device; a bidi() target opens paths against app.url');
  rejectUnknownKeys('app', app, APP_KEYS);
  if (app.url === undefined) throw new ConfigurationError('INVALID_CONFIG', "needs app.url: bidi() opens the app at a URL, such as app: { url: 'http://localhost:3000' }");
  if (fileApp === true) throw new ConfigurationError('INVALID_CONFIG', 'names a file for app.url, which a bidi() target cannot open yet: serve it over http(s)');
  if (app.basicAuth !== undefined) throw new ConfigurationError('INVALID_CONFIG', 'declares app.basicAuth, which a bidi() target cannot send yet');
}

/** For `e2e doctor`: whether a run has a browser to start. */
async function doctor(options: ResolvedBidiOptions, { projectRoot, headed }: EngineDoctorOptions): Promise<readonly EngineDoctorCheck[]> {
  if (options.provider !== undefined) {
    return [{ id: 'browser', status: 'pass', message: `browser provider "${options.provider.name}" (${options.provider.scope ?? 'worker'} scope)` }];
  }
  if (options.connect !== undefined) {
    return [{ id: 'browser', status: 'pass', message: 'remote Chromium over CDP (connect.cdpEndpoint)' }];
  }
  if (options.executablePath !== undefined) {
    const executable = path.resolve(projectRoot, options.executablePath);
    if (!isExecutableFile(executable)) return [{ id: 'browser', status: 'fail', message: `bidi({ executablePath }) names ${executable}, which is not an executable file` }];
    return [{ id: 'browser', status: 'pass', message: `${options.browser} at ${executable}` }];
  }
  const found = describeBrowser(options.browser, headed, process.env);
  return [{ id: 'browser', status: found.status, message: found.message }];
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
