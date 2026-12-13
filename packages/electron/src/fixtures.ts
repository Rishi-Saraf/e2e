/**
 * What an `electron()` target adds to a test's `context` and to each of its
 * screens, as types only: what the package's public entries declare, apart
 * from the engine's own modules.
 */

import type { EngineExtension, Expectable, Locator, TextMatch, TestWindowContext } from '@e2e-dev/core/engine';
import type { WindowScreen } from '@e2e-dev/core';
import type { DialogHandler } from './dialogs.ts';
import type { ElectronScreenMembers } from './screen-members.ts';

/**
 * One window of the running app: a `BrowserWindow`, a `WebContentsView`, or a
 * `<webview>` guest. The same window is the same object for as long as the
 * app runs.
 * @deprecated Use the window as a screen: `context.screens()` and `context.waitForScreen()` give an `ElectronScreen`. Removed no earlier than June 7, 2027.
 */
export interface ElectronWindow {
  /** The document's current title, or the OS window's when the document has none. */
  title(): Promise<string>;
  /** The page's current URL. */
  url(): Promise<string>;
  /** Whether this is the active window, the one `context`'s members and the agent act on. A test's `screen` stays on the first window. */
  isActive(): boolean;
  /** Whether the window has closed. */
  isClosed(): boolean;
  /** Makes this the active window. Rejects with `ACTION_FAILED` when it has closed. */
  activate(): Promise<void>;
  /**
   * Runs `fn` in the window's page, with the app's own globals, and returns
   * what it returns as plain data: JSON, or `undefined` when it returns
   * nothing. `fn` is sent as source text: it cannot close over the test's
   * variables, so pass them as `arg`.
   */
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  /** Runs `fn` in the window's page with `arg`, which must be JSON. */
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  /** Reloads the window's document and resolves once it has loaded again. */
  reload(): Promise<void>;
  /** Closes the window, past any `beforeunload` guard. When it was the active window, the window that opened it is active again, else the one active before it. */
  close(): Promise<void>;
}

/**
 * Which window `electron.window()` finds: the first whose title (the document's or the OS window's) and URL match, a string exactly or a RegExp.
 * @deprecated Use `ScreenMatcher` from `e2e` with `context.waitForScreen()`. Removed no earlier than June 7, 2027.
 */
export interface WindowMatcher {
  readonly title?: string | RegExp;
  readonly url?: string | RegExp;
}

/**
 * The main process's `electron` module, as a function passed to `evaluate`
 * receives it: typed by the project's own `electron` package, a peer of
 * this one.
 */
export type ElectronMainModule = typeof import('electron');

/** What `context.launch` adds to the target's own launch arguments and the engine's `env`. */
export interface ElectronLaunchOptions {
  /** Arguments after the target's `app.launchArguments`: the app's own switches and Chromium's. */
  readonly launchArguments?: readonly string[] | undefined;
  /** Variables over the engine's `env`. Never `ELECTRON_RUN_AS_NODE` or `NODE_OPTIONS`. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** The directory the app's process starts in, over the engine's `cwd`: absolute, or relative to the project root. */
  readonly cwd?: string | undefined;
  /** How long the launch may take, in milliseconds. Default: the test's `timeout`. */
  readonly timeout?: number | undefined;
}

/** Options for `context.keyboard.press`. */
export interface ElectronPressOptions {
  /**
   * Sends the key through the operating system to the active window, as a
   * keyboard does, so the app's menu takes its accelerators and
   * `before-input-event` sees the key. macOS only, with Accessibility
   * permission. The window must be shown and be the app's key window. With
   * the app in the background, only the menu takes the key.
   */
  readonly native?: boolean;
}

/** Keyboard input to the active window, for whatever holds focus there. */
export interface ElectronKeyboard {
  /** Presses one key, with its modifiers: `'Escape'`, `'ControlOrMeta+A'`, `'Shift+Tab'`. */
  press(key: string, options?: ElectronPressOptions): Promise<void>;
  /** Holds one key until `up`; a held modifier applies to the keys and mouse events after it. */
  down(key: string): Promise<void>;
  /** Releases a held key. */
  up(key: string): Promise<void>;
  /** Types plain text key by key, `delay` milliseconds apart. Never a secret: fill one with `locator.fill`. */
  type(text: string, options?: { readonly delay?: number }): Promise<void>;
  /** Inserts text as an input method's commit would: input events and no key events. */
  insertText(text: string): Promise<void>;
}

/** One item of the app's menu bar, as `context.menu.items()` reads it. */
export interface ElectronMenuItem {
  /** The label the menu shows. */
  readonly label: string;
  readonly enabled: boolean;
  /**
   * The item shows a mark: a checkbox or radio item that is checked, or, in
   * the Window menu macOS adds, its own mark on a window. Electron updates
   * the mark up to a second after a click changed it: poll for it with
   * `expect.poll`.
   */
  readonly checked: boolean;
  /**
   * Its accelerator in the `press` grammar (`'Shift+Meta+D'`), which
   * `context.keyboard.press(shortcut, { native: true })` presses. Absent
   * for an item with none, and for a key a native press cannot press: `+`,
   * shifted punctuation such as `?`, a character this Mac's keyboard layout
   * has no unshifted key for, a shortcut that needs the Fn key, and one that
   * quits, logs out, or force-quits, such as `Meta+Q`.
   */
  readonly shortcut?: string;
  /** The items of its submenu; absent for an item that runs something. */
  readonly submenu?: readonly ElectronMenuItem[];
}

/**
 * The app's menu bar, read and pressed through macOS accessibility with the
 * menus closed, so nothing opens on screen and the app may stay in the
 * background. macOS only, with Accessibility permission.
 */
export interface ElectronMenu {
  /**
   * Every item of the menu bar, with their submenus, from the menu named for
   * the app on. Items macOS adds (in Edit and Window) are listed too.
   * Hidden items, the system's Apple menu, and an item with no label (a
   * separator, or one showing only an icon) are not.
   */
  items(): Promise<readonly ElectronMenuItem[]>;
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

/** Pointer input to the active window, in viewport CSS pixels. */
export interface ElectronMouse {
  /** Moves the pointer to a point of the viewport. */
  move(x: number, y: number): Promise<void>;
  /** Presses a button where the pointer is; the left one by default. */
  down(options?: { readonly button?: 'left' | 'right' | 'middle' }): Promise<void>;
  /** Releases a button where the pointer is; the left one by default. */
  up(options?: { readonly button?: 'left' | 'right' | 'middle' }): Promise<void>;
  /** Scrolls by a wheel turn where the pointer is. */
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

/** What `expect(context)` asserts of the active window, each polled until the assertion timeout or `timeout`. `expect(electron)` has them too. */
export interface ElectronExpectation {
  /** The same matchers, negated. */
  readonly not: ElectronExpectation;
  /** The window's URL: a string is an absolute URL, compared as one; a `RegExp` is tested against it. */
  toHaveURL(expected: string | RegExp, options?: { readonly ignoreCase?: boolean; readonly timeout?: number }): Promise<void>;
  /** The window's title, the document's or else the OS window's. */
  toHaveTitle(expected: TextMatch, options?: { readonly timeout?: number }): Promise<void>;
  /** The `class` attribute of the one node `target` matches: a string is the whole class list, a `RegExp` is tested against it. */
  toHaveClass(target: Locator, expected: TextMatch, options?: { readonly timeout?: number }): Promise<void>;
}

/** Deterministic Electron app management: flat on `context` (`context.launch()`), and the deprecated `electron` fixture. */
export interface Electron extends Expectable<ElectronExpectation> {
  /**
   * The directory the app keeps its data in for this context, empty until
   * the app writes to it. It exists before the app is launched, so a test can
   * put data in it first, or pass it on with `launch({ env })`.
   */
  readonly userDataDir: string;
  /**
   * Launches the app fresh, as `app.open()` does, with arguments and
   * variables of this test's own added to the target's. They stay for the
   * rest of the test: `app.open()`, `app.restart()`, and `app.clearState()`
   * launch with them too. Another `launch()` replaces them; it does not add
   * to them.
   */
  launch(options?: ElectronLaunchOptions): Promise<void>;
  /**
   * The active window, the one `context`'s members and the agent act on. Throws `INVALID_STATE` when the app has no open window.
   * @deprecated Use `isActive()` on the screens `context.screens()` gives. Removed no earlier than June 7, 2027.
   */
  activeWindow(): ElectronWindow;
  /**
   * Waits for the active window's URL to match: a string is an absolute URL,
   * never a glob or a path; a `RegExp` is tested against it. Rejects with `ASSERTION_FAILED` after
   * `timeout` milliseconds, or else the assertion timeout.
   */
  waitForURL(url: string | RegExp, options?: { readonly timeout?: number }): Promise<void>;
  /** Keyboard input to the active window. */
  readonly keyboard: ElectronKeyboard;
  /** Pointer input to the active window. */
  readonly mouse: ElectronMouse;
  /** The app's menu bar, on macOS. */
  readonly menu: ElectronMenu;
  /**
   * Runs `fn` in the app's main process and returns what it returns, which
   * must be serializable. `fn` is sent as source text: it cannot close over
   * the test's variables, so pass them as `arg`. Code with the main
   * process's full authority, as trusted as the test itself.
   */
  evaluate<R>(fn: (electron: ElectronMainModule) => R | Promise<R>): Promise<R>;
  /** Runs `fn` in the main process with `arg`, which a function that takes one must be given. */
  evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A): Promise<R>;
  /**
   * The app's open windows, in the order the engine registered them: each once
   * it has a renderer, after it started loading its first page. This is not
   * strictly load-start order: two windows that start loading at about the
   * same time can come in either order.
   * @deprecated Use `context.screens()`. Removed no earlier than June 7, 2027.
   */
  windows(): readonly ElectronWindow[];
  /**
   * Runs a trigger and waits for the window it opens, then resolves with that
   * window once it is the active one. Rejects with `ACTION_FAILED` when no
   * window opens within `timeout` milliseconds, or else the action timeout.
   * @deprecated Use `context.waitForScreen()`, and `activate()` on the screen it gives when the agent or `context` must act on it. Removed no earlier than June 7, 2027.
   */
  waitForWindow(trigger: () => Promise<void>, options?: { readonly timeout?: number }): Promise<ElectronWindow>;
  /**
   * The first open window whose title or URL matches, waiting for it to open
   * up to `timeout` milliseconds or else the action timeout: for a window
   * the app opens on its own. It does not become active; call `activate()`.
   * @deprecated Use `context.waitForScreen({ title, url })`. Removed no earlier than June 7, 2027.
   */
  window(which: WindowMatcher, options?: { readonly timeout?: number }): Promise<ElectronWindow>;
  /**
   * Runs `trigger` and waits for the download it starts to finish, up to
   * `timeout` milliseconds or else the action timeout. `path` and
   * `absolutePath` both name the file where the app saved it, in this
   * context's user-data directory unless the app chose another place; the
   * report keeps a copy as a `download` artifact.
   */
  waitForDownload(trigger: () => Promise<void>, options?: { readonly timeout?: number }): Promise<{ readonly path: string; readonly absolutePath: string; readonly suggestedFilename: string }>;
  /**
   * Answers the `alert` and `confirm` dialogs the app opens from now on:
   * `'accept'`, `'dismiss'`, or a function that must call `accept` or
   * `dismiss`. The newest handler wins. Resolves with what removes it. A
   * dialog no handler takes is dismissed and fails the test's next step.
   */
  onDialog(handler: DialogHandler): Promise<() => Promise<void>>;
  /**
   * A locator for a CSS selector in the active window, for an element no
   * role, label, text, or test id names. It matches in the window's
   * document and in each shadow root (an open one, or a closed one a script
   * attached), one root at a time, and never enters a frame.
   */
  locator(selector: string): Locator;
}

/**
 * One window of the app as a screen of the test's `context`: everything
 * `screen` has, on that window, whichever one is active.
 */
export interface ElectronScreen extends WindowScreen {
  /** The window's page's current URL. Rejects with `ACTION_FAILED` once the window has closed, and on `screen` while the app has no open window or is not running, as `title()` does. */
  url(): Promise<string>;
  /**
   * A locator for a CSS selector in this window, for an element no role,
   * label, text, or test id names. It matches in the window's document and
   * in each shadow root (an open one, or a closed one a script attached),
   * one root at a time, and never enters a frame.
   */
  locator(selector: string): Locator;
  /**
   * Runs `fn` in the window's page, with the app's own globals, and returns
   * what it returns as plain data: JSON, or `undefined` when it returns
   * nothing. `fn` is sent as source text: it cannot close over the test's
   * variables, so pass them as `arg`.
   * Rejects with `ACTION_FAILED` in the states `url()` does.
   */
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  /** Runs `fn` in the window's page with `arg`, which must be JSON. */
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  /** Reloads the window's document and resolves once it has loaded again. Rejects with `ACTION_FAILED` in the states `url()` does. */
  reload(): Promise<void>;
}

/**
 * What an `electron()` target adds to the test's `context`, flat: the app
 * itself, rather than a control in one of its windows. The window calls are
 * left out, since `context.screens()` and `context.waitForScreen()` replace
 * them, and so is `locator`: `screen.locator()` queries one window.
 */
export type ElectronContextMembers = Omit<Electron, 'activeWindow' | 'windows' | 'window' | 'waitForWindow' | 'locator'>;

/** What `context.metadata` reads on an `electron()` target: the versions the app's last launch reported, else the installed binary's. */
export interface ElectronMetadata {
  /** The Electron version, such as `39.2.0`; undefined when it is not known yet. */
  readonly version?: string | undefined;
  /** The Chromium version the app runs; undefined before the app first launched. */
  readonly chromium?: string | undefined;
}

/** What an Electron handle's `extend` returns, as the `electron()` engine's type carries it. */
export type ElectronExtension = EngineExtension<
  ElectronContextMembers,
  ElectronMetadata,
  {
    /** @deprecated Use `context.<method>()` instead, such as `context.launch()` and `expect(context).toHaveURL()`. */
    readonly electron: Electron;
  },
  ElectronScreenMembers,
  true
>;

/**
 * The test's `context` on an `electron()` target: the app, each of its
 * windows as a screen, and what the app does, flat on it:
 * `context.launch()`, `context.evaluate()`, `expect(context).toHaveURL()`.
 */
export interface ElectronContext extends TestWindowContext<ElectronScreen, 'electron', ElectronMetadata>, ElectronContextMembers {
  readonly metadata: ElectronMetadata;
}

/** What a session on an `electron()` target holds beside `app`: `context` and `screen` with each window's own members. */
export interface ElectronFixtures {
  readonly context: ElectronContext;
  readonly screen: ElectronScreen;
  /**
   * The app itself.
   * @deprecated Use `context.<method>()` directly, such as `context.launch()` and `expect(context).toHaveURL()`.
   */
  readonly electron: Electron;
}
