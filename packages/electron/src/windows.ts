/**
 * The running app's windows: the registry of the pages it opened, which one
 * is shown (the one a call that names no window goes to, as the agent's do),
 * which one is first (the one a test's `screen` stays on), and the node refs
 * that name a node in one.
 */

import { FIRST_SCREEN, TestError, type EngineScreenList, type NodeRef } from '@e2e-dev/core/engine';
import { invalidState, notActionable, stale } from './errors.ts';
import type { PageTarget } from './page.ts';

/** The observation root's id: one surface, one root, whichever window it reads. */
export const ROOT_ID = 'window';

/** How many times `screens` reads the titles of windows that opened while it waited, before it lists only those it read. */
const TITLE_PASSES = 3;

/** One open window of the app: its page and the serial its node ids carry. */
export interface AppWindow {
  readonly page: PageTarget;
  readonly serial: number;
}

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
  /**
   * The serial of the window `FIRST_SCREEN` names, open or closed: replaced
   * only by a launch, or by a window that opens while none is open. The
   * serial, not the window, is kept, so a closed window can be collected.
   */
  private firstSerial: number | undefined;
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
    if (this.open().length === 0) this.firstSerial = window.serial;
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

  /** Forgets every window: the app quit. The first one's serial is kept, so what it logs as it closes still names it, until a launch replaces it. */
  clear(): void {
    this.crashed.clear();
    this.byPage.clear();
    this.shown = undefined;
    this.history = [];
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
    this.firstSerial = window.serial;
  }

  /** Whether `window` is the one `FIRST_SCREEN` names, open or closed. */
  isFirst(window: AppWindow): boolean {
    return this.firstSerial === window.serial;
  }

  /** The window `FIRST_SCREEN` names, while it is open. */
  first(): AppWindow | undefined {
    return this.open().find((window) => window.serial === this.firstSerial);
  }

  /** Whether `window` is one of the open windows. */
  includes(window: AppWindow): boolean {
    return this.byPage.get(window.page) === window && isOpen(window);
  }

  /**
   * `screens.list`: the open windows in the order they opened, each with the
   * id that names it in an operation. The titles are read at once, so a busy
   * window's, which is waited for, holds no other window's back; a window
   * that closed during the wait is left out, and one that opened during it is
   * read in another pass. The list and which window is shown and first are
   * taken together after the last pass, so a shown or first window is always
   * one the list holds.
   */
  async screens(title: (window: AppWindow) => Promise<string>): Promise<EngineScreenList> {
    const titles = new Map<AppWindow, string>();
    for (let pass = 0; pass < TITLE_PASSES; pass++) {
      const unread = this.open().filter((window) => !titles.has(window));
      if (unread.length === 0) break;
      const read = await Promise.all(unread.map(async (window) => [window, await title(window)] as const));
      for (const [window, text] of read) titles.set(window, text);
    }
    const screens = this.open().flatMap((window) => {
      const read = titles.get(window);
      return read === undefined ? [] : [{ id: screenId(window), title: read, location: window.page.url() }];
    });
    const listed = (window: AppWindow | undefined): string | undefined => (window !== undefined && titles.has(window) ? screenId(window) : undefined);
    return { screens, primaryId: listed(this.first()), activeId: listed(this.current()) };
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
}

function windowCount(count: number): string {
  return `${count} window${count === 1 ? '' : 's'}`;
}

/** Whether a window is one the app shows its user: open, and not an inspector the app's own DevTools opened. */
function isOpen(window: AppWindow): boolean {
  return !window.page.isClosed() && !window.page.url().startsWith('devtools://');
}
