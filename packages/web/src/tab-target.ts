/**
 * The tab one engine call reads or acts on: the tab shown when the call names
 * no screen, else the tab it names (`EngineCall.screenId`), which stays
 * in the background. References, observation turns, and freshness are the
 * tab's own, so calls on two tabs interleave without superseding each other.
 */

import type { Page } from 'playwright-core';
import { callAborted, EngineError, raceAbort, type EngineCall } from '@e2e-dev/core/engine';
import type { AttemptSession, AttemptTab } from './attempt-session.ts';
import type { RefRegistry } from './refs.ts';

/** What a call with no open page fails with. */
export const NO_PAGE_OPEN = 'no app page is open; call app.open() or screen.navigate() first';

/** What a navigation asks of the tab it goes to: `openPage` opens the attempt's page when no tab is open. */
export interface OpenPage {
  readonly openPage?: boolean;
}

export class TabTarget {
  /** The tab's page when the call started; a reconnect gives the tab another. */
  readonly page: Page;
  private readonly connection: object;

  /** `named` when the call names the tab, so that it holds whichever tab is shown. */
  constructor(private readonly session: AttemptSession, readonly tab: AttemptTab, private readonly named: boolean) {
    this.page = tab.page;
    this.connection = session.token();
  }

  get refs(): RefRegistry {
    return this.tab.refs;
  }

  /**
   * Rejects work that outlived what it read: a superseded connection, an
   * ended attempt, a tab that closed, or, for a call that named no screen,
   * another tab shown in its place.
   */
  check(): void {
    this.session.check(this.connection);
    const current = this.named ? this.session.isOpen(this.tab) : this.session.shownTab() === this.tab;
    if (!current || this.tab.page !== this.page) {
      throw new EngineError('NODE_STALE', 'the tab changed while reading the screen', { retryable: true });
    }
  }

  /**
   * A check for between the steps of one input: a delayed focus read or key
   * must not continue input past the operation's end, into a retired
   * connection, or onto another tab.
   */
  checkpoint(signal: AbortSignal, label: string): () => void {
    return () => {
      if (signal.aborted) throw callAborted(signal, label);
      this.check();
    };
  }

  /** Whether the tab closed as a tab does, rather than with the connection. */
  closed(): boolean {
    return this.session.tabClosed(this.page);
  }

  /** An observation commits its references and freshness together, against the tab it read. */
  observed(): void {
    this.check();
    this.tab.observed = true;
  }

  /** Observation-backed pointer and keyboard input needs evidence captured after recovery. */
  requireObservation(): void {
    if (!this.tab.observed) throw new EngineError('NODE_STALE', 'observe the screen again after CDP recovery before acting', { retryable: true });
  }

  /**
   * Runs one observation of the tab after every earlier one of it has
   * finished, so each publishes its references in turn instead of the later
   * one superseding a capture still in flight. Another tab's observations
   * are not waited for. Time spent waiting comes out of the operation's.
   */
  async observeInTurn<T>(operation: EngineCall, capture: (operation: EngineCall) => Promise<T>): Promise<T> {
    const queued = Date.now();
    const before = this.tab.observing;
    let finished!: () => void;
    const mine = new Promise<void>((resolve) => { finished = resolve; });
    this.tab.observing = before.then(() => mine);
    try {
      await raceAbort(before, operation.signal, 'observe');
      return await capture({ ...operation, timeoutMs: Math.max(1, operation.timeoutMs - (Date.now() - queued)) });
    } finally {
      finished();
    }
  }
}
