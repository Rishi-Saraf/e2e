/**
 * What the page did on its own during an attempt: for the harness's app log,
 * console output, exceptions nothing caught, requests that failed, and
 * responses with an error status; apart from it, where the page went (a
 * navigation, a new tab, a frame loading). These are the first things to
 * read when a step fails because the app broke rather than the test.
 */

import type { BrowserContext, CDPSession, ConsoleMessage, Frame, Page, Request, Response } from 'playwright-core';
import type { EngineEvent, LogLevel, LogLocation } from '@e2e-dev/core/engine';
import type { BrowserName } from './browser-connection.ts';

/** The level of each console message type that is not `info`, which the rest (`log`, `dir`, `table`, ...) are. */
const CONSOLE_LEVELS: Readonly<Record<string, LogLevel>> = {
  error: 'error',
  assert: 'error',
  warning: 'warning',
  debug: 'debug',
  trace: 'debug',
  verbose: 'debug',
};

/** The screen a page's console messages and errors belong to: its tab's id, and whether `FIRST_SCREEN` names that tab. */
export interface PageScreen {
  readonly id: string;
  readonly first: boolean;
}

/**
 * Entries of each kind that a page that may yet join the tabs holds, the
 * oldest of each dropped first, so chatter never pushes an error out.
 */
const HELD_LOG_LIMIT = 500;

/**
 * Characters the entries of each kind that such a page holds may add up
 * to, the oldest dropped first but the newest always kept. Core cuts each
 * field only once it has the entry, after redaction, so a held entry is
 * as long as the page logged it.
 */
const HELD_LOG_CHARS = 1_048_576;

/**
 * What a page logs, in the groups `app.logs` and `app.errors` keep apart: an
 * error nothing caught, a console error or warning, and any other console
 * line; and apart from them, a failed request and a navigation.
 */
type PageLogKind = 'pageError' | 'errorOrWarning' | 'infoOrDebug' | 'network' | 'navigation';

/** Hands on one entry a page logged with the screen of the tab it came from. */
type DeliverLog = (screen: PageScreen | undefined) => void;

/** Documents that are no place the app went: a fresh tab, an inline frame. */
const NO_PLACE = new Set(['about:blank', 'about:srcdoc']);

/** What the app log asks the engine to tell its own navigations from the app's. */
export interface NavigationLog {
  /** Whether the engine is navigating the tab `page` is open in, shown or not: the step that asked for it already tells it. */
  readonly ownNavigation: (page: Page) => boolean;
  /** The tab the attempt shows; every other page is a tab in the background. */
  readonly testPage: () => Page | undefined;
  /** Whether what `page` logs is left out: a tab a persistent browser had open beside its own, or its own tab until the attempt takes it. */
  readonly leftOut: (page: Page) => boolean;
  /**
   * Hands `deliver` the screen of the tab `page` is or was, which its entry
   * of `kind` names, once known; never for a page that is no part of the
   * attempt.
   */
  readonly withScreen: (page: Page, kind: PageLogKind, chars: number, deliver: DeliverLog) => void;
}

/**
 * Which screen each page's console messages and errors name. What a page
 * logs before it joins the tabs waits until it joins, is known not to, or
 * closes. A tab a persistent browser had open beside its own is no part of
 * the attempt, and what it logs is dropped; so is what the browser's own
 * tab logs until the attempt takes it for its first page.
 */
export class PageLogTracker {
  /** The screen of each page that was one of the attempt's tabs, kept after the tab closes. */
  private readonly screens = new WeakMap<Page, PageScreen>();
  /** What each held page logged, until it joins, is known not to, or closes. */
  private readonly held = new WeakMap<Page, { readonly kind: PageLogKind; readonly chars: number; readonly deliver: DeliverLog }[]>();
  /** Tabs a persistent browser had open beside its own, and its pages that closed before the attempt could tell. */
  private readonly foreign = new WeakSet<Page>();
  /** The targets of those tabs, which a reconnect finds them by. */
  private readonly foreignTargets = new Set<string>();
  /** A persistent browser's own tab while it still shows its document from before the attempt. */
  private readonly earlier = new WeakSet<Page>();
  /** That tab's target, which a reconnect finds it by, until the attempt takes it. */
  private earlierTarget: string | undefined;
  /** Whether `page` is a persistent browser's page that the attempt has not opened or taken as one the app opened. */
  private readonly unclaimed: (page: Page) => boolean;

  constructor(unclaimed: (page: Page) => boolean) {
    this.unclaimed = unclaimed;
  }

  /**
   * Hands `deliver` the screen of the tab `page` is or was: at once for a
   * tab, and for a held page once it joins, is known not to, or closes.
   * Undefined for a page that never joined; never called for a foreign tab.
   * `chars` is the length of the entry's text, which a held page counts.
   */
  withScreen(page: Page, kind: PageLogKind, chars: number, deliver: DeliverLog): void {
    if (this.earlier.has(page)) return;
    const held = this.held.get(page);
    if (held !== undefined) {
      held.push({ kind, chars, deliver });
      const same = held.filter((each) => each.kind === kind);
      let count = same.length;
      let total = same.reduce((sum, each) => sum + each.chars, 0);
      for (const oldest of same) {
        if (count === 1 || (count <= HELD_LOG_LIMIT && total <= HELD_LOG_CHARS)) break;
        held.splice(held.indexOf(oldest), 1);
        count -= 1;
        total -= oldest.chars;
      }

      return;
    }
    if (!this.foreign.has(page)) deliver(this.screens.get(page));
  }

  /** Holds what `page` logs until it joins the tabs, is known not to, or closes. */
  hold(page: Page): void {
    if (this.held.has(page) || this.screens.has(page) || this.foreign.has(page)) return;
    this.held.set(page, []);
    page.once('close', () => {
      // A persistent browser's page may be a tab another client opened, and
      // closing before the attempt takes it leaves no way to tell: what it
      // held is dropped, and what it still hands on after closing, as
      // Chromium's thrown values do, so no foreign tab's entry reaches
      // `app.logs`.
      if (this.unclaimed(page)) {
        this.foreign.add(page);
        this.held.delete(page);
        return;
      }

      this.release(page);
    });
  }

  /** `page` joined the tabs as `screen`: what it held, and what it logs from now on, names it. */
  assign(page: Page, screen: PageScreen): void {
    this.screens.set(page, screen);
    this.release(page);
  }

  /** Hands on what `page` logged while it was held, with its screen when it joined the tabs. */
  release(page: Page): void {
    const held = this.held.get(page);
    if (held === undefined) return;
    this.held.delete(page);
    const screen = this.screens.get(page);
    for (const { deliver } of held) deliver(screen);
  }

  /** Marks `page`, of the target `targetId` when known, as a tab a persistent browser had open beside its own. */
  ignore(page: Page, targetId?: string): void {
    this.foreign.add(page);
    this.held.delete(page);
    if (targetId !== undefined) this.foreignTargets.add(targetId);
  }

  /** Drops what `page`, the browser's own tab of the target `targetId`, logs until the attempt takes it (`take`). */
  leaveOutUntilTaken(page: Page, targetId: string): void {
    this.earlier.add(page);
    this.earlierTarget = targetId;
  }

  /** Whether the target `targetId` is a foreign tab's. */
  isForeignTarget(targetId: string): boolean {
    return this.foreignTargets.has(targetId);
  }

  /** Whether what `page` logs is dropped: a foreign tab, or the browser's own tab the attempt has not taken yet. */
  isLeftOut(page: Page): boolean {
    return this.foreign.has(page) || this.earlier.has(page);
  }

  /** Whether the target `targetId` is the browser's own tab's, which the attempt has not taken yet. */
  isEarlierTarget(targetId: string): boolean {
    return targetId === this.earlierTarget;
  }

  /** Whether `page` is the browser's own tab the attempt has not taken yet. */
  isLeftOutUntilTaken(page: Page): boolean {
    return this.earlier.has(page);
  }

  /** The attempt took `page`, off its earlier document, for its first page: what it logs from now on waits until it joins the tabs. */
  take(page: Page): void {
    this.earlier.delete(page);
    this.earlierTarget = undefined;
    this.hold(page);
  }

  /** After a reconnect, `to` is the page of the tab that was on `from`. */
  remap(from: Page, to: Page): void {
    const screen = this.screens.get(from);
    if (screen !== undefined) this.screens.set(to, screen);
  }

  /**
   * After a reconnect has remapped the tabs: hands on what `page` held, or
   * drops it for a foreign tab and for the browser's own tab not taken yet,
   * which the browser replays its earlier document's entries to. An
   * `unowned` page is a tab another client opened while the connection was
   * down: it is foreign from now on.
   */
  reconnected(page: Page, targetId: string, unowned: boolean): void {
    if (this.foreignTargets.has(targetId)) {
      this.foreign.add(page);
    } else if (targetId === this.earlierTarget) {
      this.earlier.add(page);
    } else if (unowned) {
      this.foreign.add(page);
      this.foreignTargets.add(targetId);
    } else {
      this.release(page);
      return;
    }
    this.held.delete(page);
  }
}

/**
 * Chrome's and WebKit's console echo of a failed load, which the network
 * lines already tell. The browser logs it with no arguments, where an
 * app's own `console.error('Failed to load resource: ...')` has one.
 */
const LOAD_ECHO = 'Failed to load resource:';

/**
 * Whether a failed request is one the browser cancelled because the page
 * moved on, not the app failing: Chromium's and Firefox's abort codes, and
 * WebKit's text, read the way Playwright reads each browser's cancellation.
 */
function isCancelled(errorText: string): boolean {
  return errorText === 'net::ERR_ABORTED' || errorText === 'NS_BINDING_ABORTED' || errorText.includes('cancelled');
}

/** How long Chromium's error with no stack, as for a thrown value that is no `Error`, waits for the value's own text before it is reported as it came. */
const THROWN_VALUE_WAIT_MS = 1_000;

/** Failed loads of a tab's first document that wait at most for the tab to be reported; past it, the oldest is dropped. */
const MAX_EARLY_LOADS = 100;

/** Errors a Chromium page holds at most while they wait; past it, the oldest is reported as it came. */
const MAX_HELD_THROWS = 100;

/** A Chromium error with no stack, as for a thrown value that is no `Error`, waiting for the value's own text. */
interface HeldThrow {
  readonly name: string;
  readonly message: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Whether a context is offline, and the sessions the app log opened on its pages, which must be told too. */
interface ThrownValueSessions {
  offline: boolean;
  readonly sessions: Map<CDPSession, Page>;
}

const thrownValueSessions = new WeakMap<BrowserContext, ThrownValueSessions>();

/** The record of `context`'s offline state and app log sessions, made on first use. */
function sessionsOf(context: BrowserContext): ThrownValueSessions {
  let record = thrownValueSessions.get(context);
  if (record === undefined) {
    record = { offline: false, sessions: new Map() };
    thrownValueSessions.set(context, record);
  }

  return record;
}

/** Has `session` cut or restore its page's network, which a page that closed meanwhile needs no longer. */
async function emulateNetwork(session: CDPSession, page: Page, offline: boolean): Promise<void> {
  try {
    await session.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  } catch (cause) {
    if (!page.isClosed()) {
      throw cause;
    }
  }
}

/**
 * Takes `context` offline or back online, on the sessions the app log opened
 * on its pages too.
 */
export async function setContextOffline(context: BrowserContext, offline: boolean): Promise<void> {
  const record = sessionsOf(context);
  record.offline = offline;
  await context.setOffline(offline);
  // FIXME: Chromium keeps a page online for a document a service worker serves while any session attached to the page
  // has not asked for it offline, so each session the app log opened is told as well as Playwright's own.
  await Promise.all(Array.from(record.sessions, ([session, page]) => emulateNetwork(session, page, offline)));
}

/** Reports the context's console output, uncaught exceptions, failed requests, and navigations to `emit`, from now on. */
export function installAppLog(context: BrowserContext, emit: (event: EngineEvent) => void, navigation: NavigationLog, browserName: BrowserName): void {
  const report = (event: EngineEvent): void => {
    try {
      emit(event);
    } catch {
      // The harness's sink never fails a page event.
    }
  };
  /** Reports a network or navigation event from `page` once it is known to be part of the attempt; at once with no page, as for a service worker's request. */
  const reportOf = (page: Page | undefined, event: Extract<EngineEvent, { type: 'network' | 'navigation' }>): void => {
    if (page === undefined) {
      report(event);
      return;
    }
    const chars = event.type === 'navigation' ? event.line.length : event.method.length + event.url.length + (event.error?.length ?? 0) + (event.statusText?.length ?? 0);
    navigation.withScreen(page, event.type, chars, () => { report(event); });
  };
  const went = (page: Page, line: string): void => { reportOf(page, { type: 'navigation', line }); };
  /** Reports an event from `page` with its screen's `screenId` and `firstScreen`; none for a service worker's, or a page that never joined the tabs. */
  const reportFrom = (page: Page | null, event: Extract<EngineEvent, { type: 'console' | 'pageError' }>): void => {
    if (page === null) {
      report(event);
      return;
    }
    const kind = event.type === 'pageError' ? 'pageError' : event.level === 'error' || event.level === 'warning' ? 'errorOrWarning' : 'infoOrDebug';
    const chars =
      event.type === 'pageError' ? (event.text?.length ?? 0) + (event.error === undefined ? 0 : event.error.name.length + event.error.message.length + event.error.stack.length)
      : event.text.length + (event.location?.url.length ?? 0);
    navigation.withScreen(page, kind, chars, (known) => {
      report(known === undefined ? event : { ...event, screenId: known.id, ...(known.first ? { firstScreen: true } : {}) });
    });
  };
  context.on('console', (message) => {
    const text = message.text();
    if (text.trim() === '' || (text.startsWith(LOAD_ECHO) && message.args().length === 0)) return;
    const location = consoleLocation(message);
    reportFrom(message.page(), {
      type: 'console',
      level: CONSOLE_LEVELS[message.type()] ?? 'info',
      text,
      ...(location === undefined ? {} : { location }),
    });
  });
  /** Chromium pages whose thrown values are read from Chromium itself, and the errors each holds until its value arrives. */
  const thrown = new Map<Page, HeldThrow[]>();
  /** The session each of those pages' values is read on, once it is open. */
  const valueSessions = new Map<Page, CDPSession>();
  /** Reports `held`, with the thrown value's whole `text` as its message when it arrived. */
  const release = (page: Page, held: HeldThrow, text: string | undefined): void => {
    clearTimeout(held.timer);
    const list = thrown.get(page);
    list?.splice(list.indexOf(held), 1);
    reportFrom(page, { type: 'pageError', error: text === undefined ? { name: held.name, message: held.message, stack: '' } : { name: '', message: text, stack: '' } });
  };
  /** Reads each value a Chromium page throws or rejects with that is no `Error`, to give it back whole. */
  const readThrownValues = async (page: Page): Promise<void> => {
    // Held from now, not once the session is open: a page throws while its first document loads, and Chromium tells a
    // session the values thrown before it opened once it enables Runtime.
    thrown.set(page, []);
    const stopHolding = (): void => {
      const held = thrown.get(page) ?? [];
      thrown.delete(page);
      valueSessions.delete(page);
      for (const each of held) release(page, each, undefined);
    };
    page.once('close', stopHolding);
    let session: CDPSession;
    try {
      session = await context.newCDPSession(page);
      session.on('Runtime.exceptionThrown', ({ exceptionDetails: { exception } }) => {
        if (exception === undefined) {
          return;
        }

        // Playwright's own text for the value, split the way Playwright split it.
        const text = exception.description ?? String(exception.value);
        const colon = text.indexOf(':');
        const name = colon === -1 ? '' : text.slice(0, colon);
        const message = colon !== -1 && colon + 2 <= text.length ? text.slice(colon + 2) : text;
        const held = thrown.get(page)?.find((each) => each.name === name && each.message === message);
        if (held !== undefined) {
          // An `Error` with no stack frames waits too, though Playwright split its text right.
          release(page, held, exception.type === 'object' && exception.subtype === 'error' ? undefined : text);
        }
      });
      await session.send('Runtime.enable');
      if (thrown.has(page)) valueSessions.set(page, session);
    } catch (cause) {
      stopHolding();
      throw cause;
    }

    const record = sessionsOf(context);
    record.sessions.set(session, page);
    page.once('close', () => record.sessions.delete(session));
    if (record.offline) {
      await emulateNetwork(session, page, true);
    }
  };
  context.on('weberror', (webError) => {
    const { name, message, stack = '' } = webError.error();
    const page = webError.page();
    // Checked now as well as when the error is reported: a persistent tab that leaves its earlier document meanwhile
    // would let one that waited through it in.
    if (page !== null && navigation.leftOut(page)) {
      return;
    }

    // FIXME: Playwright splits the text of a thrown value that is no `Error` at its first colon and drops the character
    // after it, which an `Error`'s `: ` makes a space: `pw:hunter2` reads as `pw` and `unter2`, so no redaction finds the
    // secret whole, and `:ready` as no name and `eady`. WebKit keeps the text as the stack's first line, which gives it
    // back. Chromium tells such a value with no stack, and right after this event tells the value itself to the page's
    // own session, so each error with no stack waits for it. One that never comes, as from a frame in another process,
    // is reported as Playwright gave it once that session answers, or the wait ends.
    const [line = ''] = stack.split('\n');
    if (name !== '' && line.startsWith(`${name}:`) && line[name.length + 1] !== ' ' && line.slice(name.length + 2) === message) {
      reportFrom(page, { type: 'pageError', error: { name: '', message: line, stack } });
      return;
    }

    const list = page === null || stack !== '' ? undefined : thrown.get(page);
    if (page === null || list === undefined) {
      reportFrom(page, { type: 'pageError', error: { name, message, stack } });
      return;
    }

    const [oldest] = list;
    if (oldest !== undefined && list.length >= MAX_HELD_THROWS) {
      release(page, oldest, undefined);
    }

    const held: HeldThrow = { name, message, timer: setTimeout(() => release(page, held, undefined), THROWN_VALUE_WAIT_MS) };
    list.push(held);
    // The page's main thread tells the session the value before it answers a command sent after this event, so a
    // value not told by then never comes, as one a worker or a frame in another process throws. The wait still ends
    // it while the page is too busy to answer.
    valueSessions.get(page)?.send('Runtime.getIsolateId').then(() => {
      if (thrown.get(page)?.includes(held) === true) release(page, held, undefined);
    }, () => {
      // A page that closed reported what it held as it closed.
    });
  });
  /** Failed loads of a tab's first document, which Playwright reports before the tab, each waiting for it. */
  const early: { readonly request: Request; readonly event: Extract<EngineEvent, { type: 'network' }> }[] = [];
  /** Reports `event` of `request` as its page's, a service worker's at once. */
  const reportNetwork = (request: Request, event: Extract<EngineEvent, { type: 'network' }>): void => {
    if (request.serviceWorker() !== null) {
      report(event);
      return;
    }
    const page = requestPage(request);
    if (page !== undefined) {
      reportOf(page, event);
      return;
    }
    // Held rather than reported: the tab may turn out to be another client's, whose loads are none of the attempt's.
    early.push({ request, event });
    if (early.length > MAX_EARLY_LOADS) early.shift();
  };
  context.on('requestfailed', (request) => {
    const failure = request.failure()?.errorText ?? 'failed';
    if (isCancelled(failure)) return;
    reportNetwork(request, { type: 'network', method: request.method(), url: request.url(), error: failure });
  });
  context.on('response', (response) => {
    const status = response.status();
    if (status < 400 || isMissingFavicon(response)) return;
    const statusText = response.statusText();
    const request = response.request();
    reportNetwork(request, { type: 'network', method: request.method(), url: response.url(), status, ...(statusText === '' ? {} : { statusText }) });
  });
  /** The URL each tab the app opened was told at, which its first navigation commits and need not tell again. */
  const announced = new WeakMap<Page, string>();
  /** Tabs the app opened with no document yet, told once one commits; a download leaves its tab so for good. */
  const unannounced = new WeakSet<Page>();
  /** Tells that the app opened a tab at `url`, as a line of `page`: the tab's own, or the tab that opened it. */
  const opened = (page: Page, url: string): void => {
    const at = NO_PLACE.has(url) ? '' : ` at ${url}`;
    went(page, `the app opened a new tab${at}`);
  };
  const watch = (page: Page): void => {
    if (browserName === 'chromium') {
      readThrownValues(page).catch(() => {
        // A tab that closed first throws nothing more, and one Chromium refused a session reports its errors as they come.
      });
    }

    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && unannounced.has(page)) {
        if (page.url() === '') return;
        unannounced.delete(page);
        opened(page, page.url());
        return;
      }
      if (frame === page.mainFrame() && announced.has(page)) {
        const at = announced.get(page);
        announced.delete(page);
        if (frame.url() === at) return;
      }
      const line = navigationLine(page, frame, page !== navigation.testPage(), navigation);
      if (line !== undefined) went(page, line);
    });
    // A tab the app opened (`window.open`, a `target="_blank"` link); the screen stays on its tab.
    page.on('popup', (tab) => {
      const url = tab.url();
      if (url === '') {
        unannounced.add(tab);
        return;
      }
      announced.set(tab, url);
      opened(page, url);
    });
  };
  for (const page of context.pages()) watch(page);
  context.on('page', (page) => {
    watch(page);
    for (const each of early.filter(({ request }) => requestPage(request) === page)) {
      early.splice(early.indexOf(each), 1);
      reportOf(page, each.event);
    }
  });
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

/** The page `request` was made from, or undefined for a service worker's or a tab's first document before the tab is reported. */
function requestPage(request: Request): Page | undefined {
  try {
    return request.frame().page();
  } catch {
    return undefined;
  }
}

/** Where a console message was logged from, 1-based, when the browser says. */
function consoleLocation(message: ConsoleMessage): LogLocation | undefined {
  const { url, line, column } = message.location();
  if (url === '') return undefined;
  return { url, ...(line >= 0 ? { line: line + 1 } : {}), ...(column >= 0 ? { column: column + 1 } : {}) };
}

/** A browser's own request for a site icon the app never served: noise on every page of most apps. */
function isMissingFavicon(response: Response): boolean {
  return response.status() === 404 && new URL(response.url()).pathname === '/favicon.ico';
}
