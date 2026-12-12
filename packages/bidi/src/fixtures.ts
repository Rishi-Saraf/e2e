/**
 * What a `bidi()` target adds to a test's `context` and to each `screen`,
 * as types only: what the package's public entries declare, apart from the
 * engine's own modules. The members on `context` are a subset of
 * `@e2e-dev/web`'s, with the same names and signatures, so a test written
 * for one reads the same on the other.
 */

import type { App, WindowScreen } from '@e2e-dev/core';
import type { EngineExtension, Expectable, JsonValue, Locator, Screen, TextMatch, TestWindowContext } from '@e2e-dev/core/engine';
import type { DialogHandler } from './dialogs.ts';
import type { BrowserName } from './install/index.ts';

/** `app` on a bidi target. A `bidi()` target always declares `app.url`, so `baseUrl` is always set. */
export interface BidiApp extends App {
  /** The target's `app.url` with the run's port and no trailing slash: `${app.baseUrl}/api/users`. */
  readonly baseUrl: string;
}

/** What a session on a `bidi()` target holds, typed for it. */
export interface BidiFixtures {
  readonly app: BidiApp;
  readonly context: BidiContext;
  readonly screen: BidiScreen;
  /**
   * The browser this context drives. `browser.name` and `browser.version`
   * are `context.metadata.browser` and `context.metadata.version`.
   * @deprecated Use `context.<method>()` directly, such as `context.goto()` and `expect(context).toHaveURL()`.
   */
  readonly browser: BidiBrowser;
}

/** What a bidi target adds to each screen: `url`, `goto`, and `evaluate` as `context` has them, and selector queries. */
export interface BidiScreenMembers extends Pick<BidiBrowser, 'url' | 'goto' | 'evaluate'> {
  /** Creates a CSS or XPath locator on this screen. */
  locator(selector: string): Locator;
  /** Creates a screen query scope inside one iframe of this screen. */
  frameLocator(selector: string): FrameScreen;
}

/**
 * One tab of the context as a screen: the test's `screen` is the first, and
 * `context.screens()`, `waitForScreen`, and `newScreen` give the others.
 * `url`, `goto`, and `evaluate` are `context`'s, on this tab
 * whichever one is active.
 */
export interface BidiScreen extends WindowScreen, BidiScreenMembers {}

/**
 * What a bidi target adds to `context`, flat: every `BidiBrowser` member but
 * `name` and `version`, which `context.metadata` holds, and the tab calls
 * `context.screens()`, `context.newScreen()`, and `context.waitForScreen()` replace.
 */
export type BidiBrowserMembers = Omit<BidiBrowser, 'name' | 'version' | 'tabs' | 'newTab' | 'waitForPopup'>;

/** What a bidi target adds to `context`: its navigation, cookies, dialogs, keyboard, and mouse, and `expect(context)`'s matchers. */
export type BidiContextMembers = BidiBrowserMembers;

/** What `context.metadata` reads on a bidi target. */
export interface BidiMetadata {
  /** The browser the engine launched: the `bidi({ browser })` value. */
  readonly browser: BrowserName;
  /** The version the running browser reports. */
  readonly version: string;
}

/** What a bidi handle's `extend` returns, as the `bidi()` engine's type carries it. */
export type BidiExtension = EngineExtension<
  BidiContextMembers,
  BidiMetadata,
  {
    /** @deprecated Use `context.<method>()` instead, such as `context.goto()` and `expect(context).toHaveURL()`. */
    readonly browser: BidiBrowser;
  },
  BidiScreenMembers,
  'opens',
  BidiApp
>;

/**
 * `context` on a bidi target: the context's tabs, each a screen of its
 * own, and what the browser does, flat on it: `context.goto()`,
 * `context.cookies()`, `expect(context).toHaveURL()`.
 */
export interface BidiContext extends TestWindowContext<BidiScreen, 'web', BidiMetadata>, BidiContextMembers {
  readonly metadata: BidiMetadata;
  /** Opens a blank tab of the context, sharing its cookies and storage. It does not become the active one, and `screen` stays the first. */
  newScreen(): Promise<BidiScreen>;
}

/** A cookie's fields, apart from where it applies. */
export interface CookieFields {
  /** Cookie name. */
  name: string;
  /** Cookie value. */
  value: string;
  /** Unix timestamp in whole seconds. */
  expires?: number;
  /** HttpOnly flag. */
  httpOnly?: boolean;
  /** Secure flag. */
  secure?: boolean;
  /** SameSite attribute. */
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** `url`, or `domain` with an optional `path`, never both. */
export type Cookie = CookieFields &
  (
    | { url: string; domain?: never; path?: never }
    | { url?: never; domain: string; path?: string }
  );

/** Cookie filters are combined; strings match exactly, RegExp matches the field. */
export interface CookieFilter {
  name?: string | RegExp;
  domain?: string | RegExp;
  path?: string | RegExp;
}

/** The `expect(context)` matchers, which `expect(browser)` has too. */
export interface BidiBrowserExpectation {
  /** Inverts the matcher. */
  readonly not: BidiBrowserExpectation;
  /** Waits for the current URL to match; `ignoreCase` compares a string case-insensitively and adds the `i` flag to a RegExp, `false` removes it. */
  toHaveURL(expected: string | RegExp, options?: { ignoreCase?: boolean; timeout?: number }): Promise<void>;
  /** Waits for the current title to match. */
  toHaveTitle(expected: TextMatch, options?: { timeout?: number }): Promise<void>;
  /** Waits for the target's `class` attribute to match: a string is the whole normalized class list, a RegExp is tested against it. */
  toHaveClass(target: Locator, expected: TextMatch, options?: { timeout?: number }): Promise<void>;
}

/**
 * The screen scope `screen.frameLocator` returns. Every `Screen` query
 * answers from inside the frame, and `locator` and `frameLocator` follow it
 * in.
 */
export interface FrameScreen extends Screen {
  /** Creates a CSS or XPath locator inside this frame. */
  locator(selector: string): Locator;
  /** Creates a screen query scope inside an iframe nested in this frame. */
  frameLocator(selector: string): FrameScreen;
}

/**
 * One tab of the context: its first, one the app opened, or one
 * `browser.newTab` opened. The same tab is the same object for the whole
 * context.
 * @deprecated Use the tab as a screen: `context.screens()`, `context.waitForScreen()`, and `context.newScreen()` give a `BidiScreen`. Removed no earlier than June 7, 2027.
 */
export interface BidiBrowserTab {
  /** Returns the tab's current URL. */
  url(): Promise<string>;
  /** Returns the tab's current title. */
  title(): Promise<string>;
  /** Whether this is the active tab, the one `expect(context)`, the agent, and the browser's page methods act on. */
  isActive(): boolean;
  /** Whether the tab has closed. */
  isClosed(): boolean;
  /** Makes this the active tab. Rejects with `ACTION_FAILED` when it has closed. */
  activate(): Promise<void>;
  /** Closes the tab. When it was the active tab, the tab before it becomes active. */
  close(): Promise<void>;
}

/**
 * The deprecated `browser` fixture: the browser a context drives over
 * WebDriver BiDi, showing one active tab. Its members are on `context`
 * itself, and `name` and `version` are in `context.metadata`.
 * Navigation, reads, `evaluate`, the keyboard and
 * mouse, and `expect(context)` act on the active tab, while `screen`
 * stays on the first one; cookies and dialog handlers cover every tab of the
 * context. A tab the app opens joins `tabs()` but does not become active on
 * its own: `waitForPopup` makes the tab its trigger opens active, and
 * `activate` any other. Selector queries are each screen's:
 * `screen.locator` and `screen.frameLocator`.
 */
export interface BidiBrowser extends Expectable<BidiBrowserExpectation> {
  /** The browser the engine launched: the `bidi({ browser })` value. */
  readonly name: BrowserName;
  /** The version the running browser reports, such as `158.0.8127.107`. */
  readonly version: string;
  /** Navigates to an allowed URL; resolves once the page loaded, or once its DOM is parsed with `waitUntil: 'domcontentloaded'`. */
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded'; timeout?: number }): Promise<void>;
  /** Reloads the current document. */
  reload(options?: { timeout?: number }): Promise<void>;
  /** Navigates browser history back once. */
  back(options?: { timeout?: number }): Promise<void>;
  /** Navigates browser history forward once. */
  forward(options?: { timeout?: number }): Promise<void>;
  /** Returns the current URL. */
  url(): Promise<string>;
  /** Returns the current title. */
  title(): Promise<string>;
  /** Waits for the current URL to match: a string is a URL glob, resolved against the base URL. */
  waitForURL(url: string | RegExp, options?: { timeout?: number }): Promise<void>;
  /** Evaluates trusted test code in the page: a function, or a string expression whose value is returned, called first if it is a function. */
  evaluate<T extends JsonValue>(fn: string | (() => T | Promise<T>)): Promise<T>;
  /** Evaluates trusted test code with one required JSON-safe argument. */
  evaluate<T extends JsonValue, Arg extends JsonValue>(fn: string | ((arg: Arg) => T | Promise<T>), arg: Arg): Promise<T>;
  /**
   * Returns every cookie of the context, or only those a request to `urls`
   * (one URL or several) would carry. A relative URL resolves against the
   * base URL.
   */
  cookies(urls?: string | readonly string[]): Promise<Cookie[]>;
  /** Sets cookies after URL validation. */
  setCookies(cookies: readonly Cookie[]): Promise<void>;
  /** Removes matching cookies only; without filters removes every cookie, preserving other storage. */
  clearCookies(options?: CookieFilter): Promise<void>;
  /** Sets the viewport size of every tab of the context. */
  setViewport(size: { width: number; height: number }): Promise<void>;
  /** Registers a context-scoped dialog handler and returns an unsubscribe function. */
  onDialog(handler: DialogHandler): Promise<() => Promise<void>>;
  /**
   * Returns the open tabs, in the order they opened.
   * @deprecated Use `context.screens()`. Removed no earlier than June 7, 2027.
   */
  tabs(): readonly BidiBrowserTab[];
  /**
   * Runs a trigger and waits for the tab it opens, then resolves with that tab once it is the active tab.
   * @deprecated Use `context.waitForScreen()`, and `activate()` on the screen it gives when the agent or `context` must act on it. Removed no earlier than June 7, 2027.
   */
  waitForPopup(trigger: () => Promise<void>, options?: { timeout?: number }): Promise<BidiBrowserTab>;
  /**
   * Opens a blank tab of the context, sharing its cookies and storage, and makes it the active tab.
   * @deprecated Use `context.newScreen()`, and `activate()` on the screen it gives. Removed no earlier than June 7, 2027.
   */
  newTab(): Promise<BidiBrowserTab>;
  /** Viewport-level keyboard, for whatever has focus. */
  readonly keyboard: {
    /** Sends one key, with its modifiers: `'Escape'`, `'ControlOrMeta+A'`, `'Shift+Tab'`. */
    press(key: string): Promise<void>;
    /** Holds one key until up. */
    down(key: string): Promise<void>;
    /** Releases a held key. */
    up(key: string): Promise<void>;
    /** Types plain text. Never a secret: fill one with `locator.fill`. */
    type(text: string): Promise<void>;
  };
  /** Pointer input from test code, in viewport CSS pixels. */
  readonly mouse: {
    /** Moves the pointer. */
    move(x: number, y: number): Promise<void>;
    /** Scrolls the pointer wheel. */
    wheel(deltaX: number, deltaY: number): Promise<void>;
    /** Presses the primary pointer button. */
    down(): Promise<void>;
    /** Releases the primary pointer button. */
    up(): Promise<void>;
  };
}
