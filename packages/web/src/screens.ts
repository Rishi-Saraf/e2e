/**
 * The engine's `screens` group: the handle's tabs, each addressable on its
 * own. A call that names a tab reads or acts on it in the background;
 * `focus` alone shows it.
 */

import type { Page } from 'playwright-core';
import { Deadline, EngineError, withTimeout, type EngineCall, type EngineScreen, type EngineScreens } from '@e2e-dev/core/engine';
import { NO_PAGE_OPEN } from './tab-target.ts';
import { readTab } from './page-reads.ts';
import type { AttemptSession, AttemptTab } from './attempt-session.ts';
import { invalidState, isNavigationRace, isPwTimeout } from './support.ts';
import type { PlaywrightSurface } from './surface.ts';

/** How long a tab gets to say its document's title, as a window of `@e2e-dev/electron` does. */
const TITLE_MS = 1_000;

/**
 * The document title of a tab. A read that loses its document to a
 * navigation is made again of the document that replaced it: the title a
 * user reads is the new one. A tab that does not say it within `TITLE_MS`
 * (its page is busy) has an empty one, so it holds back no listing of the
 * others.
 */
async function titleOf(page: Page, operation: EngineCall): Promise<string> {
  const deadline = new Deadline(Math.min(TITLE_MS, operation.timeoutMs));
  const unanswered = new Error('the tab did not say its title in time');
  const read = async (): Promise<string> => {
    for (;;) {
      try {
        return await page.title();
      } catch (cause) {
        if (page.isClosed() || isPwTimeout(cause) || !isNavigationRace(cause) || operation.signal.aborted) throw cause;
        if (deadline.expired()) throw unanswered;
      }
    }
  };
  return await withTimeout(read(), Math.max(1, deadline.remaining()), () => unanswered).catch((cause: unknown) => (cause === unanswered ? '' : Promise.reject(cause)));
}

async function describe(session: AttemptSession, tab: AttemptTab, operation: EngineCall): Promise<EngineScreen> {
  const id = session.idOf(tab);
  const title = await titleOf(tab.page, operation);
  return { id, title, location: tab.page.url() };
}

/** The `screens` group of `surface`'s handle: a call that names a tab reads or acts on it in the background. */
export function screensOf(surface: PlaywrightSurface): Required<EngineScreens> {
  return {
    url: (call) => readTab(surface, call, 'url'),
    title: (call) => readTab(surface, call, 'title'),
    list: (call) => surface.guard(call, 'screens', async (current) => {
      const session = surface.requireSession();
      const tabs = session.openTabs().filter((tab) => session.isOpen(tab));
      const listed = await Promise.all(tabs.map(async (tab) => {
        try {
          return await describe(session, tab, current);
        } catch (cause) {
          // A tab that closed while it was read is not an open screen.
          if (tab.page.isClosed()) return undefined;
          throw cause;
        }
      }));
      if (call.screenId !== undefined && !listed.some(Boolean)) throw invalidState(NO_PAGE_OPEN);
      return {
        screens: listed.filter((screen) => screen !== undefined),
        primaryId: listed[tabs.findIndex((tab) => session.isFirst(tab))]?.id,
        activeId: listed[tabs.findIndex((tab) => session.shownTab() === tab)]?.id,
      };
    }),
    focus: ({ id, foreground }, call) => surface.guard(call, 'screen', (current) => {
      const session = surface.requireSession();
      if (foreground === true && !surface.worker.headed && surface.worker.settings.connect === undefined && surface.worker.leases === undefined) {
        throw new EngineError('UNSUPPORTED_CAPABILITY', 'cannot bring a headless browser window to the front; open the session with headed: true', { retryable: false });
      }
      return session.showTab(session.target(id).tab, { foreground: foreground === true, signal: current.signal });
    }),
    close: ({ id }, call) => surface.guard(call, 'screen', () => {
      const session = surface.requireSession();
      return session.closeTab(session.target(id).tab);
    }),
    open: (call) => surface.guard(call, 'screen', async (current) => {
      const session = surface.requireSession();
      const tab = await session.openTab(current.signal);
      return { id: session.idOf(tab), title: '', location: 'about:blank' };
    }),
  };
}
