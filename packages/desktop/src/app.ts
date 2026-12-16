/**
 * The app a desktop target declares: checked at config load by `validate`,
 * and read back from `EngineApp.declared` when a worker starts.
 */

import path from 'node:path';
import { ConfigurationError, rejectUnknownKeys, type EngineAppDeclaration, type EngineValidateOptions, type EngineValidateResult } from '@e2e-dev/core/engine';
import { appleUserDefaults, checkLaunchArguments, type ResolvedLaunchArguments } from './launch-arguments.ts';
import type { DesktopPlatform } from './options.ts';

/** What the engine reads of a target's `app`. */
export interface DesktopApp {
  /** An installed app: a bundle id or an app name on macOS, an executable's name on Windows. */
  readonly bundleId?: string;
  /** A built `.app` bundle or `.exe`, relative to the project root. */
  readonly appPath?: string;
  readonly launchArguments?: ResolvedLaunchArguments;
  /** Local file paths to open as documents on launch, resolved relative to the project root when relative. */
  readonly openFiles?: readonly string[];
}

/**
 * Every key a desktop target's `app` may carry: the fields core checks
 * itself and the ones this engine reads. `url`, `linkBase`, and
 * `permissions` are listed so each is refused with its reason rather than
 * as a misspelling.
 */
const APP_KEYS: readonly string[] = ['url', 'basicAuth', 'linkBase', 'identity', 'environment', 'bundleId', 'appPath', 'launchArguments', 'openFiles', 'permissions'];

/**
 * A desktop target launches an app: `bundleId` names an installed one, or
 * `appPath` names a built `.app` bundle or `.exe`. Either extension passes
 * here, since a config loads on any OS; `start` refuses the other OS's. The
 * identity that binds saved sessions is the bundle id, else the build path.
 */
export function validateDesktopApp(app: EngineAppDeclaration, { fileApp }: EngineValidateOptions, platform: DesktopPlatform): EngineValidateResult {
  if (fileApp === true) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.url names a file, but a desktop() target drives an installed app; name it with app.bundleId or app.appPath');
  }
  if (app.url !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.url is declared, but a desktop() target drives an installed app; name it with app.bundleId or app.appPath');
  }
  rejectUnknownKeys('app', app, APP_KEYS);
  if (app['linkBase'] !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.linkBase is declared, but a desktop() target opens no links; app.open() launches the app');
  }
  if (app['permissions'] !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.permissions is declared, which a desktop() target cannot set');
  }
  const { bundleId, appPath, launchArguments } = desktopApp(app);
  if (bundleId === undefined && appPath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "a desktop() target needs app.bundleId or app.appPath: it launches an installed app, such as app: { bundleId: 'com.example.app' } or app: { appPath: 'build/Example.app' }",
    );
  }
  if (appPath !== undefined && !/\.app[/\\]?$/.test(appPath) && !/\.exe$/i.test(appPath)) {
    throw new ConfigurationError('INVALID_CONFIG', `app.appPath must name a macOS .app bundle or a Windows .exe, got ${JSON.stringify(appPath)}`);
  }
  if (platform === 'windows' && launchArguments !== undefined && !Array.isArray(launchArguments)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.launchArguments is an object, which only a macOS app reads, as user defaults; a Windows desktop() target takes a list of command-line arguments, such as ['--profile', 'test']",
    );
  }
  if (bundleId !== undefined) return { appIdentity: bundleId };
  // The declared build path, relative and with `/`, names the same app on every machine and OS: `./build/App.app/` is `build/App.app`.
  return appPath === undefined ? {} : { appIdentity: path.posix.normalize(appPath.replaceAll('\\', '/')).replace(/(.)\/$/, '$1') };
}

/** The desktop fields of a declaration, each checked for its shape; `INVALID_CONFIG` for one of the wrong type. */
export function desktopApp(declared: EngineAppDeclaration): DesktopApp {
  const bundleId = nonEmpty(declared['bundleId'], 'app.bundleId');
  const appPath = nonEmpty(declared['appPath'], 'app.appPath');
  const launchArguments = checkLaunchArguments('app.launchArguments', declared['launchArguments']);
  const openFiles = checkOpenFiles('app.openFiles', declared['openFiles']);
  return {
    ...(bundleId === undefined ? {} : { bundleId }),
    ...(appPath === undefined ? {} : { appPath }),
    ...(launchArguments === undefined ? {} : { launchArguments }),
    ...(openFiles === undefined ? {} : { openFiles }),
  };
}

/**
 * Local file paths to open as documents on launch: an array of non-empty
 * strings without NUL characters. A malformed value fails with `INVALID_CONFIG`.
 */
function checkOpenFiles(label: string, declared: unknown): readonly string[] | undefined {
  if (declared === undefined) return undefined;
  if (!Array.isArray(declared)) {
    const got = declared === null ? 'null' : `a ${typeof declared}`;
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be an array of file paths, got ${got}`);
  }
  for (const [index, entry] of declared.entries()) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new ConfigurationError('INVALID_CONFIG', `${label} item ${index} must be a non-empty file path`);
    }
    if (entry.includes('\u0000')) {
      throw new ConfigurationError('INVALID_CONFIG', `${label} item ${index} holds a NUL character`);
    }
  }
  return declared as readonly string[];
}

function nonEmpty(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') throw new ConfigurationError('INVALID_CONFIG', `${label} must be a non-empty string`);
  return value;
}

/**
 * The target's launch arguments as process arguments: a list as written, and
 * on macOS an object spelled as user defaults, as `NSUserDefaults` reads
 * them. `validate` refuses an object on Windows, which has no such reader.
 */
export function launchArgumentList(app: Pick<DesktopApp, 'launchArguments'>, platform: DesktopPlatform): readonly string[] {
  const { launchArguments } = app;
  if (launchArguments === undefined) return [];
  if (Array.isArray(launchArguments)) return launchArguments;
  if (platform !== 'macos') throw new ConfigurationError('INVALID_CONFIG', 'app.launchArguments is an object, which only a macOS app reads; a Windows desktop() target takes a list of command-line arguments');
  return appleUserDefaults(launchArguments);
}
