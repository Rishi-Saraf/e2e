/** What a `web()` target adds to a test's `context` and each `screen`, as types only. */

import type { WebLaunchOptions } from './engine.ts';
import type { ActionOptions, App, JsonValue, Keyboard, Locator, WindowScreen } from '@e2e-dev/core';
import type { LaunchFixture, EngineExtension, ScreenScope, Expectable, TestWindowContext } from '@e2e-dev/core/engine';
import type { Browser, BrowserExpectation, BrowserMembers, WebMetadata } from './browser.ts';

/**
 * `app` on a web target: `open()` activates the first tab or opens it
 * at `app.url`. `close()` closes every tab and keeps the
 * browser context, its cookies, storage, and routes. A `web()` target always
 * declares `app.url`, so `baseUrl` is always set.
 */
export interface WebApp extends App {
  /** The target's `app.url` with the run's port and no trailing slash: `${app.baseUrl}/api/users`. */
  readonly baseUrl: string;
}

/**
 * The screen scope `screen.frameLocator` returns. Every `Screen` query
 * answers from inside the frame, and because the frame's document is the
 * browser's, the web-only escape hatches follow it in: `locator` for a CSS
 * or XPath selector on a control with no accessible name, `frameLocator`
 * for a frame nested inside this one.
 */
export interface FrameScreen extends ScreenScope {
  /** Creates a web-only CSS or XPath locator inside this frame. */
  locator(selector: string): Locator;
  /** Creates a screen query scope inside an iframe nested in this frame. */
  frameLocator(selector: string): FrameScreen;
}

/**
 * What a web target adds to each screen: the tab's page calls, its history,
 * keys, and mouse, its selector queries, and `expect(screen)`'s
 * `toHaveURL`, `toHaveTitle`, and `toHaveClass`, on this tab.
 */
export interface WebScreenMembers extends Expectable<BrowserExpectation> {
  /** Returns the tab's current URL. */
  url(): Promise<string>;
  /** Waits for this tab's URL to match: a glob against `app.url`, or a RegExp. */
  waitForURL(url: string | RegExp, options?: { timeout?: number }): Promise<void>;
  /** Reloads the tab's document. */
  reload(options?: ActionOptions): Promise<void>;
  /** Navigates the tab's history forward once. */
  forward(options?: ActionOptions): Promise<void>;
  /** Keys sent to this tab, by Playwright's key names. */
  readonly keyboard: WebKeyboard;
  /**
   * Direct pointer input on this tab, independent of agent observations.
   * After CDP recovery, test code can read current geometry with `evaluate`
   * before starting a pointer sequence.
   */
  readonly mouse: WebMouse;
  /**
   * Creates a web-only CSS or XPath locator on this tab. With `within`, the
   * selector runs from each element that locator matches, like Playwright's
   * `within.locator(selector)`, and inside its frame.
   */
  locator(selector: string, options?: { within?: Locator }): Locator;
  /** Creates a screen query scope inside one iframe of this tab. */
  frameLocator(selector: string): FrameScreen;
  /** Evaluates trusted test code in the tab's page: a function, or a string expression whose value is returned, called first if it is a function. */
  evaluate<T extends JsonValue>(fn: string | (() => T | Promise<T>)): Promise<T>;
  /** Evaluates trusted test code with one required JSON-safe argument. */
  evaluate<T extends JsonValue, Arg extends JsonValue>(fn: string | ((arg: Arg) => T | Promise<T>), arg: Arg): Promise<T>;
}

/** What `screen.keyboard.type` takes beside the text. */
export interface WebTypeOptions extends ActionOptions {
  /** Milliseconds between keys. Default: 0. */
  delay?: number;
}

/**
 * Keys sent to one tab, for whatever holds focus there. Keys take
 * Playwright's names: `Enter`, `Digit5`, `NumpadEnter`, `Shift+Numpad1`,
 * `ControlOrMeta+KeyA`. None takes a secret: fill one with `locator.fill`.
 */
export interface WebKeyboard extends Keyboard {
  /** Sends one key or chord. */
  press(key: string, options?: ActionOptions): Promise<void>;
  /** Types plain text key by key, `delay` milliseconds apart. */
  type(text: string, options?: WebTypeOptions): Promise<void>;
  /** Holds one key until `up`; repeated `down` calls send a repeat event. */
  down(key: string): Promise<void>;
  /** Releases a held key. */
  up(key: string): Promise<void>;
  /** Inserts text as an input method's commit would: an `input` event and no key events. */
  insertText(text: string): Promise<void>;
}

/** Pointer input on one tab. */
export interface WebMouse {
  /** Moves the pointer. */
  move(x: number, y: number): Promise<void>;
  /** Scrolls the pointer wheel. */
  wheel(deltaX: number, deltaY: number): Promise<void>;
  /** Presses the primary pointer button. */
  down(): Promise<void>;
  /** Releases the primary pointer button. */
  up(): Promise<void>;
}

/**
 * One tab of a web target. Every call goes to this tab, whichever one is
 * active, and none of them makes it the active one.
 */
export interface WebScreen extends WindowScreen, WebScreenMembers {
  readonly keyboard: WebKeyboard;
  navigate(url: string, options?: ActionOptions): Promise<void>;
}

/**
 * What a web target adds to `context`, flat: routes, cookies, dialogs,
 * downloads, and the clock. Navigation, the page's URL and title, the
 * keyboard, and the mouse are on `screen`.
 */
export type WebContextMembers = BrowserMembers;

/** What a web handle's `extend` returns, as the `web()` engine's type carries it. */
export type WebExtension = EngineExtension<
  WebContextMembers,
  WebMetadata,
  {
    /** @deprecated Use `screen` and `context` instead, such as `screen.navigate()` and `expect(screen).toHaveURL()`. */
    readonly browser: Browser;
  },
  WebScreenMembers,
  'opens',
  WebApp
>;

/**
 * The context of a web target: one browser context, its tabs as screens,
 * and what the browser does, flat on it: `context.cookies()`,
 * `context.route()`. `metadata` names the browser and its version.
 */
export interface WebContext extends TestWindowContext<WebScreen, 'web', WebMetadata>, WebContextMembers {
  readonly metadata: WebMetadata;
  readonly app: WebApp;
  /** Opens a tab, blank or at `url`, which becomes neither the active one nor `screen`. */
  newScreen(url?: string): Promise<WebScreen>;
}

/**
 * What a session on a `web()` target holds beside the core fixtures: `app`
 * with its `baseUrl` always set, `context` with what the browser does, and
 * `screen` with what a tab adds.
 */
export interface WebFixtures {
  readonly launch: LaunchFixture<WebContext, WebLaunchOptions>;
  readonly app: WebApp;
  readonly context: WebContext;
  readonly screen: WebScreen;
  /**
   * The browser this context drives. `browser.name` and `browser.version`
   * are `context.metadata.browser` and `context.metadata.version`.
   * @deprecated Use `screen` and `context` directly, such as `screen.navigate()` and `expect(screen).toHaveURL()`.
   */
  readonly browser: Browser;
}
