/**
 * What the page did on its own during an attempt: for the harness's app log,
 * console output, exceptions nothing caught, requests that failed, and
 * responses with an error status; apart from it, where the page went (a
 * navigation, a new tab, a frame loading). These are the first things to
 * read when a step fails because the app broke rather than the test.
 */

import type { BrowserContext, ConsoleMessage, Frame, Page, Response } from 'playwright-core';
import type { EngineEvent } from '@e2e-dev/core/engine';

/** Console message types worth a line; `debug` and the rest are the app talking to itself. */
const CONSOLE_LEVELS: Readonly<Record<string, 'error' | 'warning' | 'info'>> = {
  error: 'error',
  assert: 'error',
  warning: 'warning',
  log: 'info',
  info: 'info',
};

/** Documents that are no place the app went: a fresh tab, an inline frame. */
const NO_PLACE = new Set(['about:blank', 'about:srcdoc']);

/** What the app log asks the engine to tell its own navigations from the app's. */
export interface NavigationLog {
  /** Whether the engine is navigating the tab `page` is open in, shown or not: the step that asked for it already tells it. */
  readonly ownNavigation: (page: Page) => boolean;
  /** The tab the attempt shows; every other page is a tab in the background. */
  readonly testPage: () => Page | undefined;
}

/** Chrome's console echo of a failed load, which the network lines already tell. */
const LOAD_ECHO = 'Failed to load resource:';

/**
 * Whether a failed request is one the browser cancelled because the page
 * moved on, not the app failing: Chromium's and Firefox's abort codes, and
 * WebKit's text, read the way Playwright reads each browser's cancellation.
 */
function isCancelled(errorText: string): boolean {
  return errorText === 'net::ERR_ABORTED' || errorText === 'NS_BINDING_ABORTED' || errorText.includes('cancelled');
}

/** Reports the context's console output, uncaught exceptions, failed requests, and navigations to `emit`, from now on. */
export function installAppLog(context: BrowserContext, emit: (event: EngineEvent) => void, navigation: NavigationLog): void {
  const report = (event: EngineEvent): void => {
    try {
      emit(event);
    } catch {
      // The harness's sink never fails a page event.
    }
  };
  const went = (line: string): void => report({ type: 'navigation', line });
  context.on('console', (message) => {
    const level = CONSOLE_LEVELS[message.type()];
    if (level !== undefined && !message.text().startsWith(LOAD_ECHO)) report({ type: 'console', level, text: consoleText(message) });
  });
  context.on('weberror', (webError) => {
    const error = webError.error();
    const top = error.stack?.split('\n').find((line) => line.trim().startsWith('at '))?.trim();
    report({ type: 'pageError', text: `${error.name}: ${error.message}${top === undefined ? '' : ` ${top}`}` });
  });
  context.on('requestfailed', (request) => {
    const failure = request.failure()?.errorText ?? 'failed';
    if (isCancelled(failure)) return;
    report({ type: 'network', method: request.method(), url: request.url(), error: failure });
  });
  context.on('response', (response) => {
    const status = response.status();
    if (status < 400 || isMissingFavicon(response)) return;
    const statusText = response.statusText();
    report({ type: 'network', method: response.request().method(), url: response.url(), status, ...(statusText === '' ? {} : { statusText }) });
  });
  /** The URL each tab the app opened was told at, which its first navigation commits and need not tell again. */
  const announced = new WeakMap<Page, string>();
  /** Tabs the app opened with no document yet, told once one commits; a download leaves its tab so for good. */
  const unannounced = new WeakSet<Page>();
  const opened = (url: string): void => {
    const at = NO_PLACE.has(url) ? '' : ` at ${url}`;
    went(`the app opened a new tab${at}`);
  };
  const watch = (page: Page): void => {
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && unannounced.has(page)) {
        if (page.url() === '') return;
        unannounced.delete(page);
        opened(page.url());
        return;
      }
      if (frame === page.mainFrame() && announced.has(page)) {
        const at = announced.get(page);
        announced.delete(page);
        if (frame.url() === at) return;
      }
      const line = navigationLine(page, frame, page !== navigation.testPage(), navigation);
      if (line !== undefined) went(line);
    });
    // A tab the app opened (`window.open`, a `target="_blank"` link); the screen stays on its tab.
    page.on('popup', (tab) => {
      const url = tab.url();
      if (url === '') {
        unannounced.add(tab);
        return;
      }
      announced.set(tab, url);
      opened(url);
    });
  };
  for (const page of context.pages()) watch(page);
  context.on('page', watch);
}

/**
 * `navigated to /checkout`, `a background tab navigated to /help`, `frame
 * "pay" loaded /embed`: one navigation as a line, or undefined for one not
 * worth telling.
 */
function navigationLine(page: Page, frame: Frame, background: boolean, navigation: NavigationLog): string | undefined {
  const url = frame.url();
  if (NO_PLACE.has(url) || url.startsWith('data:')) return undefined;
  if (frame === page.mainFrame()) {
    if (navigation.ownNavigation(page)) return undefined;
    return background ? `a background tab navigated to ${url}` : `navigated to ${url}`;
  }
  const name = frame.name();
  return `frame${name === '' ? '' : ` "${name}"`} loaded ${url}`;
}

/** `message (at /app.js:12)`: the text, and where it was logged from when the browser says. */
function consoleText(message: ConsoleMessage): string {
  const { url, lineNumber } = message.location();
  return url === '' ? message.text() : `${message.text()} (at ${url}:${lineNumber + 1})`;
}

/** A browser's own request for a site icon the app never served: noise on every page of most apps. */
function isMissingFavicon(response: Response): boolean {
  return response.status() === 404 && new URL(response.url()).pathname === '/favicon.ico';
}
