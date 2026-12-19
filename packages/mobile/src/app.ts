/**
 * The app a `mobile()` target declares, read off the declaration core hands
 * the engine (`EngineApp.declared`), and the check `validate` runs on it at
 * config load: an installed app by `bundleId`, or a build by `appPath`.
 * Core checks only the fields it reads itself (`url`, `basicAuth`,
 * `identity`, `environment`); every other field is this engine's to check,
 * `linkBase` and unknown keys included.
 */

import path from 'node:path';
import { ConfigurationError, rejectUnknownKeys, type EngineAppDeclaration } from '@e2e-dev/core/engine';
import { assertLaunchArgumentsFor, checkLaunchArguments, type ResolvedLaunchArguments } from './launch-arguments.ts';
import { checkLinkBase, isLink } from './links.ts';
import type { LaunchPermissions, MobilePlatform, PermissionState } from './options.ts';
import { assertPermissions } from './permissions.ts';

/** The fields of a target's `app` this engine reads, as declared. */
export interface MobileAppDeclaration {
  /** The bundle id, package, or display name `app.open()` launches. */
  readonly bundleId?: string | undefined;
  /** The build the suite installs with `app.install()`, relative to the project root. */
  readonly appPath?: string | undefined;
  /** Arguments a relaunch of the pinned app hands it. */
  readonly launchArguments?: ResolvedLaunchArguments | undefined;
  /** Permissions the pinned app holds before a relaunch. */
  readonly permissions?: LaunchPermissions | undefined;
  /** The link base a path `navigate` opens joins: `screen.navigate('/orders/42')` opens `shopapp://orders/42` under `shopapp://`. */
  readonly linkBase?: string | undefined;
}

/** What reaching this machine from the device will take once a device target can open a URL. */
const LOOPBACK_NOTES: Readonly<Record<MobilePlatform, string>> = {
  ios: "a simulator shares this machine's loopback, and a hosted device cannot reach it at all",
  android: "127.0.0.1 on an Android emulator is the emulator itself (this machine is 10.0.2.2), and a hosted device cannot reach this machine's loopback at all",
};

/** Every key a `mobile()` target's `app` takes: core's own fields, then this engine's, kept equal to `MobileAppDeclaration` by the compiler. */
const APP_KEYS: readonly string[] = [
  'url',
  'basicAuth',
  'identity',
  'environment',
  ...Object.keys({ bundleId: true, appPath: true, launchArguments: true, permissions: true, linkBase: true } satisfies Record<keyof MobileAppDeclaration, true>),
];

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Drop permissions a config explicitly leaves undefined. */
function launchPermissions(raw: unknown): LaunchPermissions | undefined {
  if (raw === 'all') return raw;
  if (typeof raw !== 'object' || raw === null) return undefined;
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, PermissionState] => entry[1] !== undefined));
}

/** A field `validate` requires to be a non-blank string when declared. */
function nonBlank(declared: EngineAppDeclaration, field: keyof MobileAppDeclaration): void {
  const value = declared[field];
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `app.${field} must be a non-empty string`);
  }
}

/**
 * The declaration as this engine reads it. `validate` checked every field's
 * shape at config load, so a field of the wrong type reads as absent here,
 * and a permission left `undefined`, as a config writes one it leaves out,
 * is dropped.
 */
export function mobileApp(declared: EngineAppDeclaration): MobileAppDeclaration {
  return {
    bundleId: optionalString(declared['bundleId']),
    appPath: optionalString(declared['appPath']),
    linkBase: optionalString(declared['linkBase']),
    launchArguments: checkLaunchArguments('app.launchArguments', declared['launchArguments']),
    permissions: launchPermissions(declared['permissions']),
  };
}

/**
 * A device target launches an installed app or a build: one of `bundleId`
 * and `appPath` is required, each a non-blank string. A URL (a website in
 * the device's browser) is not supported yet, a `file:` URL never is, and a
 * link in `bundleId` is a mistake: a test opens one with `screen.navigate`.
 * An unknown key is refused, naming the nearest. Returns the identity a
 * saved session binds to: the bundle id, else the build path as declared.
 */
export function validateApp(declared: EngineAppDeclaration, fileApp: boolean, platform: MobilePlatform): { readonly appIdentity: string } {
  rejectUnknownKeys('app', declared, APP_KEYS);
  nonBlank(declared, 'bundleId');
  nonBlank(declared, 'appPath');
  if (fileApp) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.url names a file on this machine, and a mobile() target drives an installed app, not a local file; test the app with app.bundleId or app.appPath",
    );
  }
  if (declared.url !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `app.url is declared, but a mobile() target cannot open a website in the device's browser yet; test the installed app with app.bundleId or app.appPath. When it lands, note that ${LOOPBACK_NOTES[platform]}`,
    );
  }
  const app = mobileApp(declared);
  if (app.bundleId === undefined && app.appPath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "mobile() needs app.bundleId or app.appPath: it launches an installed app, such as app: { bundleId: 'com.example.app' }",
    );
  }
  if (app.bundleId !== undefined && isLink(app.bundleId)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'app.bundleId names an app by bundle id, package, or display name, not a link; a test opens a deep link or web link with screen.navigate',
    );
  }
  checkLinkBase(declared['linkBase']);
  assertLaunchArgumentsFor(platform, 'app.launchArguments', app.launchArguments);
  // The declared value, not the read one: a value of the wrong shape reads as absent.
  if (declared['permissions'] !== undefined) assertPermissions('app.permissions', declared['permissions'], 'INVALID_CONFIG');
  // The declared build path, relative and with `/`, names the same app on every machine and OS.
  return { appIdentity: app.bundleId ?? path.posix.normalize(app.appPath!.split(path.sep).join('/')) };
}
