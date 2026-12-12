/**
 * `context.menu`: the app's menu bar as the desktop driver reads it on
 * macOS, and the path of labels `context.menu.click()` names, matched
 * against it.
 */

import { EngineError, pollCondition, TestError } from '@e2e-dev/core/engine';
import type { Budget } from './budget.ts';
import { driverCall, type DesktopDriver, type RawMenuItem, type RawMenuLevelItem } from './desktop-driver.ts';
import { notActionable } from './errors.ts';
import type { ElectronMenuItem } from './fixtures.ts';
import { nativeCombo } from './native-keys.ts';

/** Whether a native press takes the shortcut: not one that quits, logs out, or force-quits. */
function pressable(shortcut: string): boolean {
  try {
    nativeCombo(shortcut);
    return true;
  } catch {
    return false;
  }
}

/** The menu bar as a test reads it, with a `shortcut` only where a native press can press it. */
export function menuItems(raw: readonly RawMenuItem[]): ElectronMenuItem[] {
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
export type MenuMatch =
  | { readonly kind: 'item'; readonly labels: string[]; readonly titles: string[][] }
  /** Nothing to press yet: the item is missing, disabled, or opens a submenu. A later read may differ. */
  | { readonly kind: 'none'; readonly reason: string }
  /** A level that matched more than one item: the test must name one. */
  | { readonly kind: 'ambiguous'; readonly reason: string };

function matches(label: string, pattern: string | RegExp): boolean {
  if (typeof pattern === 'string') return label === pattern;
  // A global or sticky RegExp keeps `lastIndex` between tests: a copy, with every flag, starts from 0 every time.
  return new RegExp(pattern).test(label);
}

function quoted(path: readonly string[]): string {
  return path.map((label) => JSON.stringify(label)).join(' > ');
}

/**
 * Matches a path, one string (exact) or RegExp per level from the menu bar
 * down, reading only the menus on it: `readLevel` answers the items of the
 * menu the labels matched so far open. The item it ends on must be enabled
 * and run something rather than open a submenu.
 */
export async function matchMenuPath(readLevel: (labels: readonly string[]) => Promise<readonly RawMenuLevelItem[]>, path: readonly (string | RegExp)[]): Promise<MenuMatch> {
  const labels: string[] = [];
  const titles: string[][] = [];
  for (const [index, pattern] of path.entries()) {
    const level = await readLevel([...labels]);
    titles.push(level.map((item) => item.title));
    const found = level.filter((item) => matches(item.title, pattern));
    const shown = quoted([...labels, String(pattern)]);
    if (found.length > 1) return { kind: 'ambiguous', reason: `${shown} matches ${found.length} items (${found.map((item) => JSON.stringify(item.title)).join(', ')}): name one exactly` };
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

/**
 * `context.menu.click(path)` within its budget: reads the menus on the path
 * until it names an enabled item that runs something, then presses it. The driver
 * checks each level against the read the path was matched on as it presses:
 * when the menu changed in between, it presses nothing, and the path is
 * matched again on a new read. A path one read matches twice is
 * `INVALID_ARGUMENT`; one that never matches is `NOT_ACTIONABLE` at the wait's
 * end, with the last reason.
 */
export async function pressMenuPath(driver: DesktopDriver, budget: Budget, pid: number, path: readonly (string | RegExp)[]): Promise<void> {
  let reason = 'the menu bar was not read in time';
  await pollCondition({
    deadline: budget.waits,
    signal: budget.call.signal,
    negated: false,
    evaluate: async () => {
      let match: MenuMatch;
      try {
        match = await matchMenuPath((labels) => driverCall(driver, budget, false, ({ timeoutMs }) => driver.menuLevel({ pid, path: [...labels], timeoutMs })), path);
      } catch (cause) {
        // An app still starting has no menu bar yet, a busy one may not answer, and a menu may change between two reads: read again.
        if (!(cause instanceof EngineError) || cause.code !== 'NOT_ACTIONABLE') throw cause;
        reason = cause.message;
        return false;
      }
      if (match.kind === 'ambiguous') throw new TestError('INVALID_ARGUMENT', `context.menu.click: ${match.reason}`);
      if (match.kind === 'none') {
        reason = match.reason;
        return false;
      }
      try {
        await driverCall(driver, budget, true, (call) => driver.menuClick({ pid, path: match.labels, titles: match.titles, ...call }));
      } catch (cause) {
        // Refused with nothing pressed: a level of the path changed since the read, or the item went or was disabled.
        if (!(cause instanceof EngineError) || cause.code !== 'NOT_ACTIONABLE') throw cause;
        reason = cause.message;
        return false;
      }
      return true;
    },
    onTimeout: () => notActionable(`context.menu.click: ${reason}`),
  });
}
