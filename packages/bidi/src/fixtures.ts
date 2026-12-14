/**
 * What a `bidi()` target adds to a test's `context` and to each `screen`,
 * as types only: what the package's public entries declare, apart from the
 * engine's own modules. The members on `context` are a subset of
 * `@e2e-dev/web`'s, with the same names and signatures, so a test written
 * for one reads the same on the other.
 */

import type { ActionOptions, App, Keyboard, WindowScreen } from '@e2e-dev/core';
import type { EngineExtension, ScreenScope, Expectable, TestWindowContext, JsonValue, Locator, TextMatch } from '@e2e-dev/core/engine';
import type { BrowserClock } from './clock.ts';
import type { DialogHandler } from './dialogs.ts';
import type { DownloadedFile } from './downloads.ts';
import type { BrowserName } from './install/index.ts';
import type { BidiMedia } from './media.ts';
import type { PageResponse, RouteMatcher, WebRequest, WebRoute } from './network.ts';
import type { WebMcp } from './webmcp.ts';

/** What a session on a `bidi()` target holds, typed for it. */
export interface BidiFixtures {
  readonly app: BidiApp;
  readonly context: BidiContext;
  readonly screen: BidiScreen;
}

/**
 * The app of a bidi target. `open()` activates the first tab or opens it at `app.url`.
 * `close()` closes every tab and keeps the context's cookies and storage.
 * A bidi target declares `app.url`, so `baseUrl` is always set.
 */
export interface BidiApp extends App {
  /** The target's `app.url` with the run's port and no trailing slash: `${app.baseUrl}/api/users`. */
  readonly baseUrl: string;
}

/** What a bidi target adds to each screen: the tab's page calls, its history, keys, and mouse, and its selector queries. */
export interface BidiScreenMembers extends Expectable<BidiExpectation> {
  /** Returns the tab's current URL. */
  url(): Promise<string>;
  /** Waits for this tab's URL to match: a string is a URL glob, resolved against the base URL. */
  waitForURL(url: string | RegExp, options?: ActionOptions): Promise<void>;
  /** Evaluates trusted test code in the tab: a function, or a string expression whose value is returned, called first if it is a function. */
  evaluate<T extends JsonValue>(fn: string | (() => T | Promise<T>)): Promise<T>;
  /** Evaluates trusted test code with one required JSON-safe argument. */
  evaluate<T extends JsonValue, Arg extends JsonValue>(fn: string | ((arg: Arg) => T | Promise<T>), arg: Arg): Promise<T>;
  /** Reloads the tab's document. */
  reload(options?: ActionOptions): Promise<void>;
  /** Navigates the tab's history forward once. */
  forward(options?: ActionOptions): Promise<void>;
  /** Keys sent to this tab, for whatever holds focus there. */
  readonly keyboard: BidiKeyboard;
  /** Pointer input on this tab, in viewport CSS pixels. */
  readonly mouse: BidiMouse;
  /** Creates a CSS or XPath locator on this screen. */
  locator(selector: string): Locator;
  /** Creates a screen query scope inside one iframe of this screen. */
  frameLocator(selector: string): FrameScreen;
}

/** Pointer input on one tab, in viewport CSS pixels. */
export interface BidiMouse {
  /** Moves the pointer. */
  move(x: number, y: number): Promise<void>;
  /** Scrolls the pointer wheel. */
  wheel(deltaX: number, deltaY: number): Promise<void>;
  /** Presses the primary pointer button. */
  down(): Promise<void>;
  /** Releases the primary pointer button. */
  up(): Promise<void>;
}

/** Keys sent to one tab, for whatever holds focus there. None takes a secret: fill one with `locator.fill`. */
export interface BidiKeyboard extends Keyboard {
  /** Sends one key, with its modifiers: `'Escape'`, `'ControlOrMeta+A'`, `'Shift+Tab'`. */
  press(key: string, options?: ActionOptions): Promise<void>;
  /** Types plain text key by key. */
  type(text: string, options?: ActionOptions): Promise<void>;
  /** Holds one key until `up`. */
  down(key: string): Promise<void>;
  /** Releases a held key. */
  up(key: string): Promise<void>;
}

/**
 * One tab of the context as a screen: the test's `screen` is the first, and
 * `context.screens()`, `waitForScreen`, and `newScreen` give the others.
 * Every call goes to this tab, whichever one is active.
 */
export interface BidiScreen extends WindowScreen, BidiScreenMembers {
  readonly keyboard: BidiKeyboard;
  navigate(url: string, options?: ActionOptions): Promise<void>;
}

/**
 * What a bidi target adds to `context`: routes, waits, cookies, dialogs,
 * media emulation, network state, clock, WebMCP, and the viewport.
 */
export interface BidiContextMembers {
  /**
   * Adds a script every document runs before the page's own, from the next
   * navigation on: JavaScript source, a `{ path }` relative to the project
   * root, or a function.
   */
  addInitScript(script: string | { path: string } | (() => unknown)): Promise<void>;
  /** Adds an init script function called with one JSON argument. */
  addInitScript<Arg extends JsonValue>(script: (arg: Arg) => unknown, arg: Arg): Promise<void>;
  /** Adds a context-scoped network route, optionally narrowed to one HTTP method. */
  route(pattern: string | RegExp | RouteMatcher, handler: (route: WebRoute) => void | Promise<void>): Promise<void>;
  /** Removes routes registered with the structurally equal pattern. */
  unroute(pattern: string | RegExp | RouteMatcher): Promise<void>;
  /** Removes all routes registered on this context. */
  unrouteAll(): Promise<void>;
  /** Waits for a response in any tab matching a URL pattern, `{ method, url }`, or predicate. */
  waitForResponse(
    pattern: string | RegExp | RouteMatcher | ((response: PageResponse) => boolean | Promise<boolean>),
    options?: { timeout?: number },
  ): Promise<PageResponse>;
  /** Waits for a request from any tab matching a URL pattern, `{ method, url }`, or predicate. */
  waitForRequest(
    pattern: string | RegExp | RouteMatcher | ((request: WebRequest) => boolean | Promise<boolean>),
    options?: { timeout?: number },
  ): Promise<WebRequest>;
  /** Takes the context offline or back online. */
  setNetwork(state: 'online' | 'offline'): Promise<void>;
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
  /** Emulates CSS media features on every open tab and every tab opened after them for the rest of the context. */
  emulateMedia(media: BidiMedia): Promise<void>;
  /** Runs a trigger and waits for one download to finish, in whichever tab it starts. */
  waitForDownload(trigger: () => Promise<void>, options?: { timeout?: number }): Promise<DownloadedFile>;
  /** Runs one trigger and waits for `options.count` completed downloads, in whichever tabs they start. */
  waitForDownloads(trigger: () => Promise<void>, options: { count: number; timeout?: number }): Promise<readonly DownloadedFile[]>;
  /** Controls time (`Date`, timers, and `requestAnimationFrame`) in every tab and frame of the context. */
  readonly clock: BrowserClock;
  /** Lists and calls tools the active tab's page registers through WebMCP. */
  readonly webmcp: WebMcp;
  /** Registers a context-scoped dialog handler and returns an unsubscribe function. */
  onDialog(handler: DialogHandler): Promise<() => Promise<void>>;
}

/** What `context.metadata` reads on a bidi target. */
export interface BidiMetadata {
  /** The browser the engine launched: the `bidi({ browser })` value. */
  readonly browser: BrowserName;
  /** The version the running browser reports. */
  readonly version: string;
}

/** What a bidi handle's `extend` returns, as the `bidi()` engine's type carries it. */
export type BidiExtension = EngineExtension<BidiContextMembers, BidiMetadata, {}, BidiScreenMembers, 'opens', BidiApp>;

/**
 * `context` on a bidi target: the context's tabs, each a screen of its
 * own, and what the browser does, flat on it: `context.cookies()` and `context.setViewport()`.
 */
export interface BidiContext extends TestWindowContext<BidiScreen, 'web', BidiMetadata>, BidiContextMembers {
  readonly metadata: BidiMetadata;
  readonly app: BidiApp;
  /** Opens a tab of the context, blank or at `url`, sharing its cookies and storage. It does not become the active one, and `screen` stays the first. */
  newScreen(url?: string): Promise<BidiScreen>;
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

/** The `expect(screen)` matchers. */
export interface BidiExpectation {
  /** Inverts the matcher. */
  readonly not: BidiExpectation;
  /** Waits for the current URL to match; `ignoreCase` compares a string case-insensitively and adds the `i` flag to a RegExp, `false` removes it. */
  toHaveURL(expected: string | RegExp, options?: { ignoreCase?: boolean; timeout?: number }): Promise<void>;
  /** Waits for the current title to match. */
  toHaveTitle(expected: TextMatch, options?: ActionOptions): Promise<void>;
  /** Waits for the target's `class` attribute to match: a string is the whole normalized class list, a RegExp is tested against it. */
  toHaveClass(target: Locator, expected: TextMatch, options?: ActionOptions): Promise<void>;
}

/**
 * The screen scope `screen.frameLocator` returns. Every `Screen` query
 * answers from inside the frame, and `locator` and `frameLocator` follow it
 * in.
 */
export interface FrameScreen extends ScreenScope {
  /** Creates a CSS or XPath locator inside this frame. */
  locator(selector: string): Locator;
  /** Creates a screen query scope inside an iframe nested in this frame. */
  frameLocator(selector: string): FrameScreen;
}
