/**
 * `app.menu`: the app's menu bar as the native driver reads it on macOS,
 * and the path of labels `app.menu.click()` names, matched against it.
 */

import { types } from 'node:util';
import {
  EngineError,
  pollCondition,
  rejectUnknownOptions,
  TestError,
  timeoutOption,
  type Deadline,
  type EngineStepFactory,
} from '@e2e-dev/core/engine';
import { DriverFailure, translate, type RawMenuItem, type RawMenuLevelItem } from './driver.ts';
import type { DesktopMenu, DesktopMenuItem } from './fixtures.ts';
import { toCombo } from './keys.ts';
import type { DesktopSurface } from './surface.ts';

/** Whether `screen.keyboard.press` takes the shortcut on macOS: not one that quits, logs out, or force-quits. */
function pressable(shortcut: string): boolean {
  try {
    toCombo(shortcut, 'macos');
    return true;
  } catch {
    return false;
  }
}

/** The menu bar as a test reads it, with a `shortcut` only where `screen.keyboard.press` can press it. */
export function menuItems(raw: readonly RawMenuItem[]): DesktopMenuItem[] {
  return raw.map((item) => ({
    label: item.title,
    enabled: item.enabled,
    checked: item.checked,
    ...(item.shortcut === undefined || !pressable(item.shortcut) ? {} : { shortcut: item.shortcut }),
    ...(item.submenu === undefined ? {} : { submenu: menuItems(item.submenu) }),
  }));
}

/**
 * What a path matched: the exact labels to press, with the labels of every
 * item at each level of the reads they were chosen on, or why it matched no
 * single item that runs something.
 */
type MenuMatch =
  | { readonly kind: 'item'; readonly labels: string[]; readonly titles: string[][] }
  /** Nothing to press yet: the item is missing, disabled, or opens a submenu. A later read may differ. */
  | { readonly kind: 'none'; readonly reason: string }
  /** A level that matched more than one item: the test must name one. */
  | { readonly kind: 'ambiguous'; readonly reason: string };

/** Whether a menu item's label matches a string exactly or a RegExp anywhere. */
function matches(label: string, pattern: string | RegExp): boolean {
  if (typeof pattern === 'string') return label === pattern;
  // A global or sticky RegExp keeps `lastIndex` between tests: a copy, with every flag, starts from 0 every time.
  return new RegExp(pattern).test(label);
}

/** Formats a matched menu path as `"File" > "Save"`. */
function quoted(path: readonly string[]): string {
  return path.map((label) => JSON.stringify(label)).join(' > ');
}

/**
 * Matches a path, one string (exact) or RegExp per level from the menu bar
 * down, reading only the menus on it: `readLevel` answers the items of the
 * menu the labels matched so far open. The item it ends on must be enabled
 * and run something rather than open a submenu.
 */
async function matchMenuPath(
  readLevel: (labels: readonly string[]) => Promise<readonly RawMenuLevelItem[]>,
  path: readonly (string | RegExp)[],
): Promise<MenuMatch> {
  const labels: string[] = [];
  const titles: string[][] = [];
  for (const [index, pattern] of path.entries()) {
    const level = await readLevel([...labels]);
    titles.push(level.map((item) => item.title));
    const found = level.filter((item) => matches(item.title, pattern));
    const shown = quoted([...labels, String(pattern)]);
    if (found.length > 1) {
      return {
        kind: 'ambiguous',
        reason: `${shown} matches ${found.length} items (${found.map((item) => JSON.stringify(item.title)).join(', ')}): name one exactly`,
      };
    }
    const [item] = found;
    if (item === undefined) return { kind: 'none', reason: `the menu has no item ${shown}` };
    labels.push(item.title);
    const last = index === path.length - 1;
    if (!last && !item.hasSubmenu) return { kind: 'none', reason: `${quoted(labels)} opens no submenu` };
    if (last && item.hasSubmenu) return { kind: 'none', reason: `${quoted(labels)} opens a submenu: name an item in it` };
    if (last && !item.enabled) return { kind: 'none', reason: `${quoted(labels)} is disabled` };
  }
  return { kind: 'item', labels, titles };
}

/** What `pressMenuPath` needs to poll and press one menu path. */
export interface MenuClickRequest {
  readonly deadline: Deadline;
  readonly signal: AbortSignal;
  readonly path: readonly (string | RegExp)[];
  readonly readLevel: (labels: readonly string[]) => Promise<readonly RawMenuLevelItem[]>;
  readonly click: (labels: string[], titles: string[][]) => Promise<void>;
}

/**
 * `app.menu.click(path)` within its budget: reads the menus on the path
 * until it names an enabled item that runs something, then presses it. The
 * driver checks each level against the read the path was matched on as it
 * presses: when the menu changed in between, it presses nothing, and the path
 * is matched again on a new read. A path one read matches twice is
 * `INVALID_ARGUMENT`; one that never matches is `NOT_ACTIONABLE` at the wait's
 * end, with the last reason.
 */
export async function pressMenuPath({ deadline, signal, path, readLevel, click }: MenuClickRequest): Promise<void> {
  let reason = 'the menu bar was not read in time';
  await pollCondition({
    deadline,
    signal,
    negated: false,
    evaluate: async () => {
      let match: MenuMatch;
      try {
        match = await matchMenuPath(readLevel, path);
      } catch (cause) {
        // An app still starting has no menu bar yet, a busy one may not answer, and a menu may change between two reads: read again.
        if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE') {
          reason = cause.message;
          return false;
        }
        // A read that timed out (either the driver's shorter read margin or the wait's end) retries while budget remains and preserves the last observed reason at timeout.
        if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') return false;
        throw cause;
      }
      if (match.kind === 'ambiguous') throw new TestError('INVALID_ARGUMENT', `app.menu.click: ${match.reason}`);
      if (match.kind === 'none') {
        reason = match.reason;
        return false;
      }
      try {
        await click(match.labels, match.titles);
      } catch (cause) {
        // Refused with nothing pressed: a level of the path changed since the read, or the item went or was disabled.
        if (!(cause instanceof EngineError) || cause.code !== 'NOT_ACTIONABLE') throw cause;
        reason = cause.message;
        return false;
      }
      return true;
    },
    onTimeout: (cause) =>
      cause instanceof Error && !(cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT')
        ? cause
        : new EngineError('NOT_ACTIONABLE', reason.startsWith('app.menu.click: ') ? reason : `app.menu.click: ${reason}`, {
            retryable: false,
          }),
  });
}

/**
 * Translates a driver failure from a menu call. Unlike a window snapshot or
 * locator ref, a missing or rebuilt menu element (`ELEMENT_NOT_FOUND`,
 * `STALE_REF`) or a busy app (`APP_UNRESPONSIVE`) is not a stale locator node:
 * it is `NOT_ACTIONABLE` so `app.menu.click` retries within its budget and
 * `app.menu.items` fails with `ACTION_FAILED` rather than `LOCATOR_NOT_FOUND`.
 */
export function translateMenuError(cause: unknown, label: string, input: boolean): Error {
  if (
    cause instanceof DriverFailure &&
    (!input || cause.notDelivered) &&
    (cause.code === 'STALE_REF' || cause.code === 'ELEMENT_NOT_FOUND' || (cause.code === 'APP_UNRESPONSIVE' && cause.details.retryable === true))
  ) {
    const text = cause.message.startsWith(`${label}: `) ? cause.message : `${label}: ${cause.message}`;
    return new EngineError('NOT_ACTIONABLE', text, { retryable: false, cause });
  }
  return translate(cause, label, input);
}

/** Menu paths accept strings and regular expressions from any realm. */
function isPattern(value: unknown): value is string | RegExp {
  return typeof value === 'string' || types.isRegExp(value);
}

/** Builds the `app.menu` member for one desktop handle, checking the revocable handle on each call. */
export function desktopMenu(surface: () => DesktopSurface, step: EngineStepFactory): DesktopMenu {
  return {
    items: step({ name: 'app.menu.items' }, (call) => surface().menuItems(call)),
    click: step(
      {
        name: 'app.menu.click',
        label: (path: readonly (string | RegExp)[]) => {
          if (!Array.isArray(path) || path.length === 0) return '';
          const segments = Array.from(path);
          return segments.every(isPattern) ? segments.map(String).join(' > ') : '';
        },
        timeout: (_path, options?: { readonly timeout?: number }) => timeoutOption(options),
      },
      async (call, path: readonly (string | RegExp)[], options?: { readonly timeout?: number }) => {
        rejectUnknownOptions('app.menu.click', options, ['timeout']);
        // `Array.from` reads a hole as undefined (which `every` would skip) and snapshots the caller's array.
        const segments = Array.isArray(path) ? Array.from(path) : undefined;
        if (segments === undefined || segments.length === 0 || !segments.every(isPattern)) {
          throw new TestError(
            'INVALID_ARGUMENT',
            `app.menu.click() takes the item's path from the menu bar down, a string or a RegExp per level: ['File', 'Save']`,
          );
        }
        await surface().clickMenu(segments, call);
      },
    ),
  };
}
