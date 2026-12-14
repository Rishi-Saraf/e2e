/**
 * The tabs of one attempt, in the order they opened: which one is shown
 * (where a call that names no screen goes), which one is first
 * (`FIRST_SCREEN`, where the test's `screen` goes), and the id each has as a
 * screen of the engine contract. `@e2e-dev/web` keeps the same rules in its
 * own `tab-set.ts`.
 */

import { FIRST_SCREEN, TestError } from '@e2e-dev/core/engine';
import { invalidState } from './errors.ts';
import type { Tab } from './tab.ts';

/** What a call with no open tab fails with, in the words of `@e2e-dev/web`. */
export const NO_TAB_OPEN = 'no app page is open; call app.open() or screen.navigate() first';

/** Who opened a tab: the attempt (its own page, `newTab`), the attempt behind the others (`blank`, for `newScreen`), or the app (`window.open`, a link with a target). */
export type TabOrigin = 'attempt' | 'blank' | 'app';

/** The failure of a call that names a tab that closed, or an id that names none: the two read the same once a tab is forgotten. */
function closedScreen(screen: string): TestError {
  return new TestError('ACTION_FAILED', `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`);
}

export class TabSet {
  private list: Tab[] = [];
  private readonly ids = new Map<Tab, string>();
  private readonly byId = new Map<string, Tab>();
  /** Counts the tabs of the attempt, so an id is never given twice in it. */
  private ordinal = 0;
  /** Kept once it has closed, so a call naming it fails instead of reading another tab. */
  private first: Tab | undefined;
  private current: Tab | undefined;
  /** Opener tab for each popup opened by an existing tab, matching `@e2e-dev/web`'s tab-close order. */
  private readonly openers = new Map<Tab, Tab>();
  /** Tabs ordered by most recently shown (last entry is most recent). */
  private recent: Tab[] = [];

  /** The open tabs, in the order they opened. */
  get open(): readonly Tab[] {
    return this.list;
  }

  /** Whether any tab is open. A tab is dropped as the browser says it closed, so none closes a turn before it leaves the list, as a page of `@e2e-dev/web` does. */
  get anyOpen(): boolean {
    return this.list.length > 0;
  }

  /** The tab a call that names no screen reads and acts on. */
  get shown(): Tab | undefined {
    return this.current;
  }

  /**
   * Takes a tab that opened. One the attempt opened is the first when there
   * has been none, or none is open, whatever closed before it. One the app
   * opened never is: whether it opened before or after the last tab closed
   * is the browser's event order, which decides nothing here.
   * Nor is a `blank` one, which `context.newScreen()` opened behind the
   * others: the tab it opened behind can close while it opens.
   */
  add(tab: Tab, origin: TabOrigin, opener?: Tab): void {
    if (origin === 'attempt' && (this.first === undefined || !this.anyOpen)) this.first = tab;
    this.ordinal += 1;
    const id = `tab-${String(this.ordinal)}`;
    this.ids.set(tab, id);
    this.byId.set(id, tab);
    this.list.push(tab);
    if (opener !== undefined && this.ids.has(opener)) this.openers.set(tab, opener);
  }

  /** Only a navigation of the pinned screen replaces a closed first tab while others remain. */
  get firstOpen(): boolean {
    return this.first !== undefined && this.ids.has(this.first) && !this.first.closed;
  }

  /** Shows an open tab: the calls that name no screen go to it from now on. */
  show(tab: Tab): void {
    if (!this.ids.has(tab)) throw notOpen();
    this.current = tab;
    const prev = this.recent.indexOf(tab);
    if (prev >= 0) this.recent.splice(prev, 1);
    this.recent.push(tab);
  }

  /** Shows a fresh first tab after a restart or a navigation that replaces a closed first tab. */
  startOver(tab: Tab): void {
    this.show(tab);
    this.first = tab;
  }

  /**
   * Forgets a tab that closed, or is being closed. When it was shown, activates
   * the tab that opened it (if still open), else the open tab shown most
   * recently, else the tab at the previous index — matching `@e2e-dev/web`.
   */
  drop(tab: Tab): void {
    tab.closed = true;
    tab.forget();
    const id = this.ids.get(tab);
    if (id === undefined) return;
    this.ids.delete(tab);
    this.byId.delete(id);
    const opener = this.openers.get(tab);
    this.openers.delete(tab);
    const index = this.list.indexOf(tab);
    this.list.splice(index, 1);
    this.recent = this.recent.filter((each) => each !== tab);
    if (this.current === tab) {
      let next: Tab | undefined;
      if (opener !== undefined && this.ids.has(opener)) {
        next = opener;
      } else if (this.recent.length > 0) {
        next = this.recent.at(-1);
      } else {
        next = this.list[Math.max(0, index - 1)];
      }
      this.current = next;
      if (next !== undefined) {
        const pos = this.recent.indexOf(next);
        if (pos >= 0) this.recent.splice(pos, 1);
        this.recent.push(next);
      }
    }
  }

  /** Forgets every tab: the user context they were in is going away. */
  dropAll(): void {
    for (const tab of this.list) {
      tab.closed = true;
      tab.forget();
    }
    this.list = [];
    this.ids.clear();
    this.byId.clear();
    this.openers.clear();
    this.recent = [];
    this.current = undefined;
    this.first = undefined;
  }

  /** Starts the ids over, for the next attempt. */
  endAttempt(): void {
    this.dropAll();
    this.ordinal = 0;
  }

  /**
   * The open tab a screen id names, `FIRST_SCREEN` among them. A tab that
   * closed is never answered with another. With no tab open the first one is
   * not lost: the next one the attempt opens takes its place.
   */
  named(screen: string): Tab {
    if (screen === FIRST_SCREEN && (this.first === undefined || !this.anyOpen)) throw invalidState(NO_TAB_OPEN);
    const tab = screen === FIRST_SCREEN ? this.first : this.byId.get(screen);
    if (tab === undefined || !this.ids.has(tab)) throw closedScreen(screen);
    return tab;
  }

  /** The id an open tab has as a screen. */
  idOf(tab: Tab): string {
    const id = this.ids.get(tab);
    if (id === undefined) throw notOpen();
    return id;
  }

  isFirst(tab: Tab): boolean {
    return this.first === tab;
  }
}

function notOpen(): TestError {
  return new TestError('ACTION_FAILED', 'the tab has closed');
}
