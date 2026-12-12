/**
 * The desktop engine's native driver (`crates/e2e-desktop-napi`), which this
 * engine loads for what the DevTools protocol cannot reach: the app's menu
 * bar, and keys that go through the operating system, so the app's menu and
 * `before-input-event` see them. It ships in `@e2e-dev/desktop`'s platform
 * packages, which are optional dependencies of this one, and runs on macOS
 * only. Nothing of the desktop engine itself is loaded, only its addon.
 *
 * Each call resolves with an envelope, `{ ok, data }` or `{ ok, error }`;
 * `driverCall` bounds it by the operation's budget and translates a failure.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import type { Budget } from './budget.ts';
import { unsupported } from './errors.ts';

/** The `error` of a failed envelope. */
interface DriverError {
  readonly code: string;
  readonly message: string;
  readonly disposition?: { readonly delivery?: string };
  readonly details?: Readonly<Record<string, unknown>>;
}

/** What a call resolves with. */
type Envelope<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: DriverError };

/** One item of the app's menu bar, as the driver reads it. */
export interface RawMenuItem {
  readonly title: string;
  readonly enabled: boolean;
  readonly checked: boolean;
  readonly shortcut?: string;
  readonly submenu?: readonly RawMenuItem[];
}

/** One item of one menu, as the driver reads it to match a path: no shortcut and no submenu read. */
export interface RawMenuLevelItem {
  readonly title: string;
  readonly enabled: boolean;
  readonly hasSubmenu: boolean;
}

/**
 * The calls this engine makes, each as the crate declares it. The desktop
 * engine's `src/native.ts`, which the build writes from the crate, must
 * satisfy this: `tests/types/desktop-driver.ts` checks it, so a call the
 * crate drops, or an argument it adds or now requires, fails the typecheck
 * here too. An option it drops does not: an object with one more property
 * still passes. The members are properties, not methods, so their
 * parameters are compared strictly rather than both ways.
 */
export interface DesktopDriver {
  readonly status: () => { readonly accessibility: boolean };
  readonly inputId: () => number;
  readonly cancelInput: (inputId: number) => void;
  readonly menuBar: (pid: number, timeoutMs: number) => Promise<Envelope<readonly RawMenuItem[]>>;
  readonly menuLevel: (options: { pid: number; path: string[]; timeoutMs: number }) => Promise<Envelope<readonly RawMenuLevelItem[]>>;
  readonly menuClick: (options: { pid: number; path: string[]; titles: string[][]; inputId?: number; timeoutMs: number }) => Promise<Envelope<unknown>>;
  readonly press: (options: { pid: number; windowId: string; combo: string; physical: boolean; inputId?: number; timeoutMs: number }) => Promise<Envelope<unknown>>;
}

/** The platform package that ships the driver built for each platform. */
const PLATFORM_PACKAGES: Readonly<Record<string, string>> = {
  'darwin-arm64': '@e2e-dev/desktop-darwin-arm64',
  'darwin-x64': '@e2e-dev/desktop-darwin-x64',
};

/** Every call of `DesktopDriver`, which a loaded addon must export: one built before a call was added lacks it. */
const CALLS = { status: true, inputId: true, cancelInput: true, menuBar: true, menuLevel: true, menuClick: true, press: true } satisfies Record<keyof DesktopDriver, true>;

const ownRequire = createRequire(import.meta.url);

let loaded: DesktopDriver | undefined;

/**
 * The driver built for this machine, loaded once: in a checkout, the build
 * `pnpm --filter @e2e-dev/desktop build:native` left beside the desktop
 * package the platform package sits in; else the platform package npm
 * installed with this one. A build that lacks one of the calls is passed
 * over, so a checkout built before them falls through to the platform
 * package, and the error says to rebuild. `UNSUPPORTED_CAPABILITY` on any OS
 * but macOS, for `what` the caller asked.
 */
export function desktopDriver(what: string): DesktopDriver {
  if (loaded !== undefined) return loaded;
  const platform = `${process.platform}-${process.arch}`;
  const packageName = PLATFORM_PACKAGES[platform];
  if (packageName === undefined) throw unsupported(`${what} runs on macOS only, through the desktop engine's native driver, which has no build for ${process.platform} on ${process.arch}`);
  const failures: string[] = [];
  for (const specifier of [checkoutBuild(packageName, platform), packageName]) {
    if (specifier === undefined) continue;
    let addon: object;
    try {
      addon = ownRequire(specifier);
    } catch (cause) {
      failures.push(`${specifier}: ${(cause as Error).message.split('\n')[0] ?? ''}`);
      continue;
    }
    if (isDriver(addon)) {
      loaded = addon;
      return loaded;
    }
    failures.push(`${specifier} has no ${missingCalls(addon).join(', ')}: it was built before them, so rebuild it with pnpm --filter @e2e-dev/desktop build:native`);
  }
  throw new EngineError('ENGINE_FAILURE', `${what} needs the desktop engine's native driver; install ${packageName}, which npm installs with @e2e-dev/electron on this platform (${failures.join('; ')})`, { retryable: false });
}

/** The calls of `DesktopDriver` an addon does not export as functions. */
function missingCalls(addon: object): string[] {
  return Object.keys(CALLS).filter((name) => typeof Reflect.get(addon, name) !== 'function');
}

/** Whether an addon exports every call of `DesktopDriver`. */
function isDriver(addon: object): addon is DesktopDriver {
  return missingCalls(addon).length === 0;
}

/**
 * The checkout build, when the platform package is the one in this
 * repository (`packages/desktop/npm/<platform>`, which ships no build there):
 * the addon `build:native` writes into the desktop package two levels up.
 */
function checkoutBuild(packageName: string, platform: string): string | undefined {
  let directory: string;
  try {
    directory = path.dirname(realpathSync(ownRequire.resolve(`${packageName}/package.json`)));
  } catch {
    return undefined;
  }
  const desktop = path.join(directory, '..', '..');
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(path.join(desktop, 'package.json'), 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof manifest !== 'object' || manifest === null || !('name' in manifest) || manifest.name !== '@e2e-dev/desktop') return undefined;
  const build = path.join(desktop, `desktop.${platform}.node`);
  return existsSync(build) ? build : undefined;
}

/**
 * Refuses unless this process may use the accessibility API: without it the
 * driver reads no menu, and macOS drops the keys it posts without a word.
 */
export function requireAccessibility(driver: DesktopDriver, what: string): void {
  if (driver.status().accessibility) return;
  throw new EngineError(
    'ENGINE_FAILURE',
    `${what} needs Accessibility permission for the app that starts e2e, such as your terminal: grant it in System Settings > Privacy & Security > Accessibility, then run again`,
    { retryable: false },
  );
}

/**
 * Runs one driver call within the budget and returns its `data`. With
 * `input`, the call is an input: it goes through the budget's check, and the
 * operation's signal cancels it before it sends anything. A failure the
 * driver says sent nothing is `NOT_ACTIONABLE` (`UNSUPPORTED_CAPABILITY` for
 * one the driver refuses outright); one that may have reached the app is
 * `ACTION_MAY_HAVE_COMMITTED`.
 */
export async function driverCall<T>(
  driver: DesktopDriver,
  budget: Budget,
  input: boolean,
  start: (call: { readonly inputId?: number; readonly timeoutMs: number }) => Promise<Envelope<T>>,
): Promise<T> {
  const inputId = input ? driver.inputId() : undefined;
  const cancel = (): void => {
    if (inputId !== undefined) driver.cancelInput(inputId);
  };
  const { signal } = budget.call;
  signal.addEventListener('abort', cancel, { once: true });
  let outcome: Envelope<T>;
  try {
    const call = { ...(inputId === undefined ? {} : { inputId }), timeoutMs: Math.max(1, budget.deadline.remaining()) };
    outcome = await (input ? budget.sendUnlessRefused(() => start(call), (answer) => !answer.ok && answer.error.disposition?.delivery === 'not_delivered') : start(call));
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  if (outcome.ok) return outcome.data;
  throw driverError(outcome.error, budget.label, input);
}

const UNSUPPORTED_CODES = new Set(['ACTION_NOT_SUPPORTED', 'POLICY_DENIED']);

/**
 * Why the driver refused a native press to an app in the background, told
 * with what an Electron test can do about it: the driver's own text names
 * the desktop engine's options, which an Electron target has none of.
 */
function backgroundRefusal(menuItem: unknown): string {
  const item = Array.isArray(menuItem) && menuItem.every((title) => typeof title === 'string') ? `"${menuItem.join(' › ')}"` : 'of the shortcut';
  return `the menu item ${item} is disabled while the app is in the background, so the key would do nothing; nothing was sent. Bring the app to the front, as context.evaluate(({ app }) => app.focus({ steal: true })) does, and press again`;
}

/** The engine error for a failure the driver reported. */
function driverError(error: DriverError, label: string, input: boolean): EngineError {
  const text = `${label}: ${error.message}`;
  if (input && error.disposition?.delivery !== 'not_delivered') return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${text} (the input may have reached the app)`, { retryable: false });
  if (UNSUPPORTED_CODES.has(error.code)) return new EngineError('UNSUPPORTED_CAPABILITY', text, { retryable: false });
  if (error.code === 'TIMEOUT' && !input) return new EngineError('OPERATION_TIMEOUT', text, { retryable: false });
  if (error.code === 'PERM_DENIED') return new EngineError('ENGINE_FAILURE', `${text}. Grant Accessibility to the app that starts e2e, such as your terminal, then run again`, { retryable: false });
  if (error.code === 'APP_NOT_FOUND') return new EngineError('INVALID_STATE', `${label}: the app quit (${error.message})`, { retryable: false });
  if (error.code === 'INTERNAL') return new EngineError('ENGINE_FAILURE', text, { retryable: false });
  if (error.details?.['cause'] === 'menu_item_disabled_in_background') return new EngineError('NOT_ACTIONABLE', `${label}: ${backgroundRefusal(error.details['menuItem'])}`, { retryable: false });
  // The OS lists no hidden or minimized window, and the app may not show one at all.
  if (error.code === 'WINDOW_NOT_FOUND') return new EngineError('NOT_ACTIONABLE', `${text}: the window is not on screen, and a native key goes to a shown window`, { retryable: false });
  return new EngineError('NOT_ACTIONABLE', text, { retryable: false });
}
