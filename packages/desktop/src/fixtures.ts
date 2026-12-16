/** What a `desktop()` target adds to a test, as types only. */

import type { App, WindowScreen } from '@e2e-dev/core';
import type { EngineExtensionOf, ContextBase, WindowScreens } from '@e2e-dev/core/engine';
import type { DesktopPlatform } from './options.ts';

/** One item of the app's menu bar, as `app.menu.items()` reads it. */
export interface DesktopMenuItem {
  /** The label the menu shows. */
  readonly label: string;
  readonly enabled: boolean;
  /**
   * The item shows a mark: a check, a dot, or a dash (such as a checked
   * checkbox or radio item, or macOS's own mark on a window in the Window menu).
   */
  readonly checked: boolean;
  /**
   * Its accelerator in the `press` grammar (`'Shift+Meta+D'`), which
   * `screen.keyboard.press(shortcut)` presses. Absent for an item with none,
   * and for a key the engine cannot press: `+`, shifted punctuation such as `?`,
   * a character this Mac's keyboard layout has no unshifted key for, a shortcut
   * that needs the Fn key, and one the engine refuses to press (such as
   * `Meta+Q`, `Alt+Meta+Escape`, or `Shift+Meta+Backspace`).
   */
  readonly shortcut?: string;
  /** The items of its submenu; absent for an item that runs something. */
  readonly submenu?: readonly DesktopMenuItem[];
}

/**
 * The app's menu bar, read and pressed through macOS accessibility with the
 * menus closed, so nothing opens on screen and the app may stay in the
 * background. macOS only.
 */
export interface DesktopMenu {
  /**
   * Every item of the menu bar, with their submenus, from the menu named for
   * the app on. Items macOS adds (in Edit and Window) are listed too.
   * Hidden items, the system's Apple menu, and an item with no label (a
   * separator, or one showing only an icon) are not.
   */
  items(): Promise<readonly DesktopMenuItem[]>;
  /**
   * Presses the item a path of labels names, one per level from the menu bar
   * down: a string matches a label exactly, a `RegExp` is tested against it.
   * Waits up to `timeout` milliseconds, or else the action timeout, for the
   * item to be there and enabled, then runs it as choosing it from the open
   * menu does. Rejects with `ACTION_FAILED` when it never is, and with
   * `INVALID_ARGUMENT` when a level matches more than one item.
   */
  click(path: readonly (string | RegExp)[], options?: { readonly timeout?: number }): Promise<void>;
}

/**
 * The app of a `desktop()` target. `open()` launches it unless it runs;
 * `{ restart: true }` relaunches it. `close()` quits it.
 */
export interface DesktopApp extends App {
  /** The app's menu bar, on macOS. */
  readonly menu: DesktopMenu;
}

/** What `context.metadata` reads on a desktop target. */
export interface DesktopMetadata {
  /** The version of the package the native driver came from. */
  readonly driverVersion: string;
}

/** A desktop target adds `app.menu` and driver metadata to core's window context. */
export type DesktopExtension = EngineExtensionOf<DesktopContext, false>;

/**
 * A desktop test's `context`: the app, with every window it has open as a
 * screen, launched with `app.open()` and quit with `app.close()`.
 * The desktop runtime serves one context at a time.
 */
export interface DesktopContext<Platform extends DesktopPlatform = DesktopPlatform> extends ContextBase<Platform, DesktopMetadata>, WindowScreens<WindowScreen> {
  readonly screen: WindowScreen;
  readonly app: DesktopApp;
}
