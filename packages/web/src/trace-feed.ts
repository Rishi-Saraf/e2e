/**
 * What the web engine tells the harness for a handle's trace, apart from the
 * app log: the screen an action left (a `snapshot` event), and the browser
 * and user agent the handle runs on (`Engine.info`). It never fails what the
 * test does.
 */

import type { Page } from 'playwright-core';
import type { EngineCall, EngineSnapshot } from '@e2e-dev/core/engine';
import { captureObservation, type CaptureSettings } from './observation-capture.ts';
import { withOperationDeadline } from './operation-budget.ts';
import { RefRegistry } from './refs.ts';
import type { TabTarget } from './tab-target.ts';

/** How long the screen an action left may take for the trace before the step goes without one. */
const TRACE_SCREEN_TIMEOUT_MS = 1_000;
/** How long the page may take to report its user agent before the facts name the browser alone. */
const ENVIRONMENT_TIMEOUT_MS = 1_000;

export class TraceFeed {
  /**
   * `tab` reads the open tab a screen id names, or the one shown for none:
   * its page, and the registry a screen is captured against, then let go.
   * `emit` takes each screen.
   */
  constructor(
    private readonly emit: (snapshot: EngineSnapshot) => void,
    private readonly tab: (screen: string | undefined) => Pick<TabTarget, 'page' | 'refs'> | undefined,
    private readonly settings: CaptureSettings,
  ) {}

  /**
   * Hands the harness the screen an action left, on the tab the action
   * named when it named one. The read is on the action's path, and only for
   * a handle opened `traced`. The screen is captured like an observation but
   * never published, so every ref a test or model holds stays valid; a page
   * that cannot answer within a second leaves the step without one.
   */
  async screenAfterAction(operation: EngineCall): Promise<void> {
    if (operation.signal.aborted) return;
    try {
      const tab = this.tab(operation.screenId);
      if (tab === undefined) return;
      const { page, refs } = tab;
      const budget = { signal: operation.signal, timeoutMs: TRACE_SCREEN_TIMEOUT_MS };
      const captured = await withOperationDeadline(budget, 'trace screen', (remaining) =>
        captureObservation(page, refs, this.settings, { ...operation, ...remaining() }, undefined),
      );
      RefRegistry.dispose(captured.generation);
      this.emit(captured.snapshot);
    } catch {
      // A screen the page could not give in time is no evidence the trace claims.
    }
  }
}

/**
 * The browser a handle runs on and, when a page is open, the user agent it
 * reports within a second. Never throws: a fact it cannot read is left out.
 */
export async function environmentFacts(browser: { name: string; version: string } | undefined, page: Page | undefined, signal: AbortSignal): Promise<Record<string, string>> {
  const facts: Record<string, string> = browser === undefined ? {} : { browser: `${browser.name} ${browser.version}` };
  if (page === undefined || page.isClosed()) return facts;
  const budget = { signal: AbortSignal.any([signal, AbortSignal.timeout(ENVIRONMENT_TIMEOUT_MS)]), timeoutMs: ENVIRONMENT_TIMEOUT_MS };
  const userAgent = await withOperationDeadline(budget, 'user agent', () => page.evaluate(() => navigator.userAgent)).catch(() => undefined);
  return typeof userAgent === 'string' ? { ...facts, 'user agent': userAgent } : facts;
}
