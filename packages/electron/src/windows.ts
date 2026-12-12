/**
 * The running app's windows: the registry of the pages it opened, which one
 * is shown (the one a call that names no window goes to, as the agent's do),
 * which one is first (the one a test's `screen` stays on), and the node refs
 * that name a node in one.
 */

import { FIRST_SCREEN, pollCondition, raceAbort, TestError, type EngineCall, type EngineScreen, type NodeRef } from '@e2e-dev/core/engine';
import { invalidState, notActionable, stale } from './errors.ts';
import { answerWithin, Budget } from './budget.ts';
import type { WindowMatcher } from './fixtures.ts';
import type { PageTarget } from './page.ts';

/** How long a window gets to say its document's title. */
const TITLE_MS = 1_000;

/** The least a lookup gives each title read, within the operation's end: one near its deadline still names the windows its miss lists. */
const TITLE_FLOOR_MS = 100;

/** The observation root's id: one surface, one root, whichever window it reads. */
export const ROOT_ID = 'window';

/** One open window of the app: its page and the serial its node ids carry. */
export interface AppWindow {
  readonly page: PageTarget;
  readonly serial: number;
}

/** Reads the OS window's title of a window's page; undefined for a view with no window of its own. */
export type WindowTitle = (page: PageTarget) => Promise<string | undefined>;

/**
 * The node id a window's node carries: the window's serial, which of its
 * documents the node was read in, and the id the reader stamped on its
 * element. `generation` is the page's when the read began, not when the id is
 * made: a navigation may have landed in between.
 */
export function nodeId(window: AppWindow, generation: number, id: string): string {
  return `${window.serial}.${generation}.${id}`;
}

/** The id a window has as a screen (`EngineCall.screenId`): its serial, which no later window of the worker gets. */
export function screenId(window: AppWindow): string {
  return String(window.serial);
}

/**
 * Where a call goes among the app's windows: the shown one for a call that
 * names no screen, else the one its screen names. `none` is an app with no
 * open window, which leaves no first one to have closed: the next to open is
 * both. `closed` is a window a call names that is no longer open, which no
 * other stands in for. What either fails with is the caller's to say.
 */
export type CallWindow = { readonly kind: 'window'; readonly window: AppWindow } | { readonly kind: 'none' } | { readonly kind: 'closed'; readonly screen: string };

/** The failure of a call that names a window no longer open: never a read of another window in its place. */
export function closedScreen(screen: string): TestError {
  return new TestError('ACTION_FAILED', `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`);
}

export class Windows {
  private readonly byPage = new Map<PageTarget, AppWindow>();
  private shownWindow: AppWindow | undefined;
  /** Told each time another window, or none, becomes the shown one. */
  onShown: ((window: AppWindow | undefined) => void) | undefined;
  /** The windows shown before the current one, oldest first: closing the shown window goes back to the latest still open, unless the window that opened it is. */
  private history: AppWindow[] = [];
  /** The window `FIRST_SCREEN` names, open or closed: replaced only by a launch, or by a window that opens while none is open. */
  private firstWindow: AppWindow | undefined;
  private nextSerial = 1;
  private readonly crashed = new Set<PageTarget>();

  private get shown(): AppWindow | undefined {
    return this.shownWindow;
  }

  private set shown(window: AppWindow | undefined) {
    if (window === this.shownWindow) return;
    this.shownWindow = window;
    this.onShown?.(window);
  }

  /** Registers a page the app opened, once; undefined when it is already known or closed. Its node ids get a serial of their own. */
  add(page: PageTarget): AppWindow | undefined {
    if (this.byPage.has(page) || page.isClosed()) return undefined;
    const window: AppWindow = { page, serial: this.nextSerial++ };
    if (this.open().length === 0) this.firstWindow = window;
    this.byPage.set(page, window);
    this.shown ??= window;
    page.on('close', () => this.discard(page));
    return window;
  }

  /**
   * Forgets a window that closed. A read can fail on a closed window before
   * its close event arrives; it discards the window itself and reads again.
   */
  discard(page: PageTarget): void {
    const window = this.byPage.get(page);
    this.byPage.delete(page);
    if (window !== undefined && this.shown === window) this.shown = this.fallback(window);
  }

  /** Marks a window whose renderer crashed, until it loads a page again. */
  markCrashed(page: PageTarget): void {
    this.crashed.add(page);
  }

  markLoaded(page: PageTarget): void {
    this.crashed.delete(page);
  }

  isCrashed(window: AppWindow): boolean {
    return this.crashed.has(window.page);
  }

  /** Forgets every window: the app quit. */
  clear(): void {
    this.crashed.clear();
    this.byPage.clear();
    this.shown = undefined;
    this.history = [];
    this.firstWindow = undefined;
  }

  /** Makes `window` the shown one, remembering the one before it. */
  private showWindow(window: AppWindow): void {
    if (this.shown !== undefined && this.shown !== window) this.history = [...this.history.filter((each) => each !== this.shown && each !== window), this.shown];
    this.shown = window;
  }

  /** The window to show once `closed` is gone: the one that opened it, else the one shown before it that is still open, else the newest. */
  private fallback(closed: AppWindow | undefined): AppWindow | undefined {
    const open = this.open();
    const opener = closed?.page.opener === undefined ? undefined : open.find((window) => window.page === closed.page.opener);
    this.history = this.history.filter((window) => open.includes(window) && window !== opener);
    return opener ?? this.history.pop() ?? open.at(-1);
  }

  /** Whether a page is registered as a window. */
  has(page: PageTarget): boolean {
    return this.byPage.has(page);
  }

  /** Whether a page is the shown window's. */
  isShownPage(page: PageTarget): boolean {
    return this.shown?.page === page;
  }

  /** The open windows, in the order they were registered: each once it has a renderer, after it started loading its first page. A `WebContentsView` is a page of its own and counts as a window. */
  open(): AppWindow[] {
    return [...this.byPage.values()].filter(isOpen).toSorted((a, b) => a.serial - b.serial);
  }

  /**
   * The shown window, which the agent and the `electron` fixture read: the one chosen, else the first the
   * app opened. Once that one closes, the window that opened it, else the
   * one shown before it that is still open, else the newest.
   */
  current(): AppWindow | undefined {
    if (this.shown !== undefined && isOpen(this.shown)) return this.shown;
    this.shown = this.fallback(this.shown);
    return this.shown;
  }

  /** The current window, or why there is none. */
  require(): AppWindow {
    const window = this.current();
    if (window === undefined) throw invalidState('the app has no open window');
    return window;
  }

  /** The window a launch ended on: the one `FIRST_SCREEN` names, though a splash or a blank window was registered before it. */
  startOn(window: AppWindow): void {
    this.firstWindow = window;
  }

  /** The window `FIRST_SCREEN` names, while it is open. */
  first(): AppWindow | undefined {
    return this.firstWindow !== undefined && this.includes(this.firstWindow) ? this.firstWindow : undefined;
  }

  /** Whether `window` is one of the open windows. */
  includes(window: AppWindow): boolean {
    return this.byPage.get(window.page) === window && isOpen(window);
  }

  /**
   * `screens.list`: the open windows in the order they opened, each with the
   * id that names it in an operation. The titles are read at once, so a busy
   * window's, which is waited for, holds no other window's back; a window
   * that closed during the wait is left out, and which is shown and first is
   * read after it.
   */
  async screens(title: (window: AppWindow) => Promise<string>): Promise<readonly EngineScreen[]> {
    const titled = await Promise.all(this.open().map(async (window) => ({ window, title: await title(window) })));
    const shown = this.current();
    const first = this.first();
    return titled
      .filter(({ window }) => this.includes(window))
      .map(({ window, title: read }) => ({ id: screenId(window), title: read, location: window.page.url(), focused: window === shown, first: window === first }));
  }

  /** Where a call goes, by its `EngineCall.screenId`. Never throws: every caller maps `none` and `closed` to its own failure. */
  resolve(screen: string | undefined): CallWindow {
    const open = this.open();
    const window = screen === undefined ? this.current() : screen === FIRST_SCREEN ? this.first() : open.find((each) => screenId(each) === screen);
    if (window !== undefined) return { kind: 'window', window };
    return screen === undefined || (screen === FIRST_SCREEN && open.length === 0) ? { kind: 'none' } : { kind: 'closed', screen };
  }

  /**
   * The window a ref names and its node's id in that window's document, in
   * the window `screen` names or else the shown one; a stale error when the
   * node is gone or from another window, and `ACTION_FAILED` when the window
   * the call names has closed.
   */
  bind(ref: NodeRef, screen?: string): { readonly window: AppWindow; readonly node: string } {
    const match = /^(\d+)\.(\d+)\.(n\d+)$/.exec(ref.id);
    if (match === null) throw stale(`node ${ref.id} is not a node of this app`);
    const where = this.resolve(screen);
    if (where.kind === 'closed') throw closedScreen(where.screen);
    if (where.kind === 'none' || where.window.serial !== Number(match[1])) throw stale(screen === undefined ? `node ${ref.id} is in a window that is not shown now` : `node ${ref.id} is in another window than the one the call names`);
    const { window } = where;
    if (window.page.generation !== Number(match[2])) throw stale(`node ${ref.id} is in a document the window no longer shows`);
    return { window, node: match[3]! };
  }

  /** Shows the open window at `index`. */
  show(index: number): AppWindow {
    const open = this.open();
    const window = open[index];
    if (window === undefined) throw notActionable(`no such window: the app has ${windowCount(open.length)} open`);
    this.showWindow(window);
    return window;
  }

  /** Makes an open window the shown one. */
  activate(window: AppWindow): void {
    if (!this.open().includes(window)) throw new TestError('ACTION_FAILED', 'the window has closed');
    this.showWindow(window);
  }

  /**
   * What a matcher reads of each window, read at once and answered in the
   * windows' order, so a window that closes while the titles are read cannot
   * shift a match onto another. Never rejects.
   */
  private describe(windowTitle: WindowTitle, windows: readonly AppWindow[], withinMs: number): Promise<Described>[] {
    return windows.map(async (window) => {
      // A window whose renderer crashed, or is busy, never answers: it is listed without a title rather than not at all,
      // and by the lookup's own time, so a busy window before a match never holds the match past it.
      const [title = '', own] = await Promise.all([answerWithin(window.page.title(), withinMs), answerWithin(windowTitle(window.page), withinMs)]);
      return { window, title, ...(own === undefined || own === title ? {} : { windowTitle: own }), url: window.page.url() };
    });
  }

  /** The first open window `which` matches, waiting for it to open until a little before the operation's deadline. It is not shown: the caller activates it. */
  async find(which: WindowMatcher, windowTitle: WindowTitle, operation: EngineCall): Promise<AppWindow> {
    let described: readonly Described[] = [];
    let found: AppWindow | undefined;
    const budget = new Budget(operation, 'electron.window');
    await raceAbort(() => pollCondition({
      deadline: budget.waits,
      signal: operation.signal,
      negated: false,
      evaluate: async () => {
        // Titles are read only when the matcher names one, and only of the windows at a URL it takes: a busy renderer
        // elsewhere answers late, and its title decides nothing.
        const candidates = this.open().filter((window) => matches(which.url, window.page.url()));
        const reads = which.title === undefined ? candidates.map((window) => Promise.resolve({ window, title: '', url: window.page.url() })) : this.describe(windowTitle, candidates, titleReadMs(budget));
        const read: Described[] = [];
        found = undefined;
        // In the windows' order: the first open window that matches wins, without waiting on a busy one after it.
        for (const pending of reads) {
          const each = await pending;
          read.push(each);
          // A match that closed while the titles were read is no match; the next read looks again.
          if (matchesWindow(each, which) && this.open().includes(each.window)) {
            found = each.window;
            break;
          }
        }
        described = read;
        return found !== undefined;
      },
      onTimeout: () => {
        // The titles of the windows at a URL the matcher takes; with no title asked for, or no window at such a URL, the URLs say why.
        const open = which.title === undefined || described.length === 0 ? this.open().map((window) => window.page.url()) : described.map(({ title }) => title);
        return notActionable(`no window matches ${describeMatcher(which)}; open: ${open.map((each) => JSON.stringify(each)).join(', ') || 'none'}`);
      },
    }), operation.signal, 'electron.window');
    if (found === undefined) throw notActionable(`no window matches ${describeMatcher(which)}`);
    return found;
  }
}

/**
 * How long one title read of a lookup gets: what is left of its wait, at
 * least `TITLE_FLOOR_MS` so a read near the wait's end still names the
 * windows, and ending within the margin the wait leaves before the
 * operation's end, where the step itself times out: the lookup's own
 * failure, naming the windows, lands first.
 */
function titleReadMs(budget: Budget): number {
  const withinMargin = (budget.deadline.remaining() + budget.waits.remaining()) / 2;
  return Math.max(0, Math.min(TITLE_MS, Math.max(TITLE_FLOOR_MS, budget.waits.remaining()), withinMargin));
}

/** One open window as a matcher reads it. */
interface Described {
  readonly window: AppWindow;
  readonly title: string;
  readonly windowTitle?: string;
  readonly url: string;
}

function windowCount(count: number): string {
  return `${count} window${count === 1 ? '' : 's'}`;
}

/** Whether a window is one the app shows its user: open, and not an inspector the app's own DevTools opened. */
function isOpen(window: AppWindow): boolean {
  return !window.page.isClosed() && !window.page.url().startsWith('devtools://');
}

/** Whether a matcher's pattern takes a value: equal to a string, or matched by a pattern; no pattern takes any value. */
function matches(pattern: string | RegExp | undefined, value: string): boolean {
  return pattern === undefined || (typeof pattern === 'string' ? value === pattern : new RegExp(pattern.source, pattern.flags).test(value));
}

function matchesWindow(window: Described, which: WindowMatcher): boolean {
  return (matches(which.title, window.title) || (window.windowTitle !== undefined && matches(which.title, window.windowTitle))) && matches(which.url, window.url);
}

function describeMatcher(which: WindowMatcher): string {
  return [which.title === undefined ? '' : `title ${String(which.title)}`, which.url === undefined ? '' : `url ${String(which.url)}`].filter(Boolean).join(' and ') || 'any window';
}
