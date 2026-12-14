/** What a `web()` target adds to a test's `context` and each `screen`, as types only. */

import type { App, JsonValue, Locator, Screen, WindowScreen } from '@e2e-dev/core';
import type { EngineExtension, TestWindowContext } from '@e2e-dev/core/engine';
import type { Browser, BrowserMembers, WebMetadata } from './browser.ts';
import type { GotoOptions } from './page-members.ts';

/** `app` on a web target. A `web()` target always declares `app.url`, so `baseUrl` is always set. */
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
export interface FrameScreen extends Screen {
  /** Creates a web-only CSS or XPath locator inside this frame. */
  locator(selector: string): Locator;
  /** Creates a screen query scope inside an iframe nested in this frame. */
  frameLocator(selector: string): FrameScreen;
}

/** What a web target adds to each screen: the tab's page calls and its selector queries. */
export interface WebScreenMembers {
  /** Returns the tab's current URL. */
  url(): Promise<string>;
  /** Navigates the tab to an allowed URL, as `context.goto` navigates the active one. */
  goto(url: string, options?: GotoOptions): Promise<void>;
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

/**
 * One tab of a web target. Every call goes to this tab, whichever one is
 * active, and none of them makes it the active one.
 */
export interface WebScreen extends WindowScreen, WebScreenMembers {}

/**
 * What a web target adds to `context`, flat: navigation, routes, cookies,
 * dialogs, downloads, the clock, the keyboard and mouse, and
 * `expect(context)`'s `toHaveURL` and `toHaveTitle`.
 */
export type WebContextMembers = BrowserMembers;

/** What a web handle's `extend` returns, as the `web()` engine's type carries it. */
export type WebExtension = EngineExtension<
  WebContextMembers,
  WebMetadata,
  {
    /** @deprecated Use `context.<method>()` instead, such as `context.goto()` and `expect(context).toHaveURL()`. */
    readonly browser: Browser;
  },
  WebScreenMembers,
  'opens',
  WebApp
>;

/**
 * The context of a web target: one browser context, its tabs as screens,
 * and what the browser does, flat on it: `context.goto()`,
 * `context.cookies()`, `expect(context).toHaveURL()`. `metadata` names the
 * browser and its version.
 */
export interface WebContext extends TestWindowContext<WebScreen, 'web', WebMetadata>, WebContextMembers {
  readonly metadata: WebMetadata;
  /** Opens a blank tab, which becomes neither the active one nor `screen`. */
  newScreen(): Promise<WebScreen>;
}

/**
 * What a session on a `web()` target holds beside the core fixtures: `app`
 * with its `baseUrl` always set, `context` with what the browser does, and
 * `screen` with what a tab adds.
 */
export interface WebFixtures {
  readonly app: WebApp;
  readonly context: WebContext;
  readonly screen: WebScreen;
  /**
   * The browser this context drives. `browser.name` and `browser.version`
   * are `context.metadata.browser` and `context.metadata.version`.
   * @deprecated Use `context.<method>()` directly, such as `context.goto()` and `expect(context).toHaveURL()`.
   */
  readonly browser: Browser;
}
